import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const STOP_WORDS = new Set(["the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her", "was", "one", "our", "out", "has", "have", "what", "who", "which", "this", "that", "with", "from", "they", "been", "said", "each", "she", "how", "their", "will", "other", "about", "many", "then", "them", "these", "some", "would", "make", "like", "into", "could", "time", "very", "when", "come", "made", "find", "more", "give", "also", "does", "did"]);

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const LOVABLE_API_KEY = Deno.env.get("LOVABLE_API_KEY");
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    if (!LOVABLE_API_KEY) throw new Error("LOVABLE_API_KEY is not configured");

    const supabase = createClient(supabaseUrl, supabaseKey);
    const { query, top_k = 10, model = "google/gemini-3-flash-preview" } = await req.json();

    if (!query) {
      return new Response(JSON.stringify({ error: "No query provided" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get all documents
    const { data: allDocs } = await supabase
      .from("documents")
      .select("id, filename")
      .eq("status", "ready");

    if (!allDocs || allDocs.length === 0) {
      return new Response(JSON.stringify({
        answer: "No documents have been uploaded yet. Please upload some documents first.",
        sources: [],
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const docMap = new Map(allDocs.map(d => [d.id, d.filename]));
    const queryLower = query.toLowerCase();

    // Extract keywords
    const keywords = queryLower
      .replace(/[^\w\s]/g, "")
      .split(/\s+/)
      .filter((w: string) => w.length > 2 && !STOP_WORDS.has(w));

    // Detect mentioned documents by chapter number or filename
    const mentionedDocIds: string[] = [];
    for (const [docId, filename] of docMap.entries()) {
      const fnLower = filename.toLowerCase();
      const chapterMatch = queryLower.match(/chapter\s*(\d+)/);
      const docChapterMatch = fnLower.match(/chapter[_\s]*(\d+)/);
      if (chapterMatch && docChapterMatch && chapterMatch[1] === docChapterMatch[1]) {
        mentionedDocIds.push(docId);
        continue;
      }
      const nameWithoutExt = fnLower.replace(/\.[^.]+$/, '').replace(/[_-]/g, ' ');
      const nameWords = nameWithoutExt.split(/\s+/).filter(w => w.length > 2);
      const matchingWords = nameWords.filter(w => queryLower.includes(w) && w.length > 2);
      if (matchingWords.length >= 2) mentionedDocIds.push(docId);
    }

    // Fetch chunks in parallel
    const chunkPromises: Promise<any[]>[] = [];

    // 1. Get chunks from mentioned documents
    for (const docId of mentionedDocIds) {
      chunkPromises.push(
        supabase.from("chunks")
          .select("id, content, page_number, chunk_index, document_id")
          .eq("document_id", docId)
          .order("chunk_index", { ascending: true })
          .limit(200)
          .then(r => r.data || [])
      );
    }

    // 2. Keyword search (top 3 keywords only for speed)
    for (const keyword of keywords.slice(0, 3)) {
      chunkPromises.push(
        supabase.from("chunks")
          .select("id, content, page_number, chunk_index, document_id")
          .ilike("content", `%${keyword}%`)
          .limit(15)
          .then(r => r.data || [])
      );
    }

    // 3. Phrase search
    if (query.length > 5) {
      chunkPromises.push(
        supabase.from("chunks")
          .select("id, content, page_number, chunk_index, document_id")
          .ilike("content", `%${query.slice(0, 80)}%`)
          .limit(15)
          .then(r => r.data || [])
      );
    }

    const results = await Promise.all(chunkPromises);

    // Deduplicate
    const seenIds = new Set<string>();
    const allChunks: any[] = [];
    for (const chunks of results) {
      for (const chunk of chunks) {
        if (!seenIds.has(chunk.id)) {
          seenIds.add(chunk.id);
          allChunks.push(chunk);
        }
      }
    }

    // Fallback if nothing found
    if (allChunks.length === 0) {
      const { data: fallback } = await supabase
        .from("chunks")
        .select("id, content, page_number, chunk_index, document_id")
        .order("chunk_index", { ascending: true })
        .limit(50);
      if (fallback) allChunks.push(...fallback);
    }

    if (allChunks.length === 0) {
      return new Response(JSON.stringify({
        answer: "No documents have been uploaded yet.",
        sources: [],
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // Score chunks
    const scored = allChunks.map(chunk => {
      const lower = chunk.content.toLowerCase();
      let score = 0;
      for (const kw of keywords) {
        const matches = lower.split(kw).length - 1;
        score += matches * 2;
      }
      if (mentionedDocIds.includes(chunk.document_id)) score += 5;
      if (lower.includes(queryLower.slice(0, 50))) score += 10;
      return { ...chunk, score };
    });

    scored.sort((a, b) => b.score - a.score);
    const topChunks = scored.slice(0, Math.min(top_k * 3, 30));

    const context = topChunks
      .map(c => `[Source: ${docMap.get(c.document_id) || "Unknown"}, Page ${c.page_number || 1}]\n${c.content}`)
      .join("\n\n---\n\n");

    // Call LLM
    const llmResponse = await fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${LOVABLE_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content: `You are a document assistant. Answer using ONLY the provided context.
Rules:
- Read ALL context carefully before answering
- Quote specific text when possible
- Cite sources with filename and page number
- If multiple documents discuss the topic, synthesize from all
- Be thorough and detailed
- Format your answer for readability:
  - Use numbered lists (1. 2. 3.) for main topics or steps
  - Use lettered sub-lists (a. b. c.) for sub-topics under a numbered item
  - Indent sub-items with spaces
  - Use "Topic: description" format for definitions
  - Separate sections with a blank line
- Do NOT use markdown symbols like **, ##, *, -, or backticks
- Write topic names plainly, not bold`
          },
          {
            role: "user",
            content: `Context:\n\n${context}\n\n---\n\nQuestion: ${query}\n\nAnswer thoroughly using the context. Cite sources. Use numbered lists for topics, lettered sub-lists for sub-topics. No markdown symbols.`
          },
        ],
      }),
    });

    if (!llmResponse.ok) {
      if (llmResponse.status === 429) {
        return new Response(JSON.stringify({ error: "Rate limit exceeded. Please try again." }), {
          status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      throw new Error("LLM generation failed");
    }

    const llmData = await llmResponse.json();
    let answer = llmData.choices?.[0]?.message?.content || "Unable to generate answer.";
    
    // Strip any remaining markdown formatting
    answer = answer
      .replace(/#{1,6}\s+/g, '')      // Remove headers
      .replace(/\*\*([^*]+)\*\*/g, '$1') // Remove bold
      .replace(/\*([^*]+)\*/g, '$1')     // Remove italic
      .replace(/^[-*]\s+/gm, '• ')      // Convert markdown bullets to bullet char
      .replace(/`([^`]+)`/g, '$1');      // Remove inline code

    const sources = [...new Set(topChunks.map(c => `${docMap.get(c.document_id) || "Unknown"} (Page ${c.page_number || 1})`))];

    return new Response(
      JSON.stringify({ answer, sources, chunks_used: topChunks.length }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error) {
    console.error("Query error:", error);
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : "Query failed" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
