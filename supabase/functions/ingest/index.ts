import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

function chunkText(text: string, chunkSize = 1000, overlap = 200): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + chunkSize, text.length);
    const chunk = text.slice(start, end).trim();
    if (chunk.length > 0) chunks.push(chunk);
    start += chunkSize - overlap;
    if (chunkSize - overlap <= 0) break;
  }
  return chunks;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 8192;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    for (let j = 0; j < slice.length; j++) {
      binary += String.fromCharCode(slice[j]);
    }
  }
  return btoa(binary);
}

function sanitizeText(text: string): string {
  return text.replace(/\u0000/g, "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, " ");
}

async function extractTextWithAI(bytes: Uint8Array, filename: string, apiKey: string): Promise<{ text: string; page: number }[]> {
  const base64 = uint8ArrayToBase64(bytes);
  const ext = filename.toLowerCase().split('.').pop() || '';
  
  const mimeMap: Record<string, string> = {
    'pdf': 'application/pdf',
    'doc': 'application/msword',
    'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'ppt': 'application/vnd.ms-powerpoint',
    'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'xls': 'application/vnd.ms-excel',
  };
  const mimeType = mimeMap[ext] || 'application/pdf';

  console.log(`Sending ${filename} (${(bytes.length / 1024).toFixed(0)}KB) to AI for extraction...`);

  // Use the fastest model for extraction
  const response = await fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "google/gemini-2.5-flash-lite",
      messages: [
        {
          role: "system",
          content: `Extract ALL text from this document. Use "===PAGE X===" to mark page breaks. Extract every word exactly as written. No summaries, no commentary.`
        },
        {
          role: "user",
          content: [
            { type: "text", text: `Extract all text from: ${filename}` },
            { type: "image_url", image_url: { url: `data:${mimeType};base64,${base64}` } }
          ]
        }
      ],
      max_tokens: 32000,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    console.error("AI extraction error:", response.status, errText);
    throw new Error(`AI extraction failed: ${response.status}`);
  }

  const data = await response.json();
  const extractedText = data.choices?.[0]?.message?.content || "";
  console.log(`Extracted ${extractedText.length} chars from ${filename}`);

  const pages: { text: string; page: number }[] = [];
  const pageRegex = /===PAGE\s*(\d+)===/gi;
  const parts = extractedText.split(pageRegex);

  if (parts.length <= 1) {
    const cleanText = sanitizeText(extractedText.replace(/===PAGE\s*\d+===/gi, '').trim());
    if (cleanText) pages.push({ text: cleanText, page: 1 });
  } else {
    for (let i = 1; i < parts.length; i += 2) {
      const pageNum = parseInt(parts[i]) || Math.ceil(i / 2);
      const pageText = sanitizeText((parts[i + 1] || '').trim());
      if (pageText) pages.push({ text: pageText, page: pageNum });
    }
  }

  if (pages.length === 0 && extractedText.trim()) {
    pages.push({ text: sanitizeText(extractedText.trim()), page: 1 });
  }

  return pages;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const LOVABLE_API_KEY = Deno.env.get("LOVABLE_API_KEY");
    const supabase = createClient(supabaseUrl, supabaseKey);

    const formData = await req.formData();
    const file = formData.get("file") as File;
    const chunkSize = parseInt(formData.get("chunk_size") as string || "1000");
    const chunkOverlap = parseInt(formData.get("chunk_overlap") as string || "200");

    if (!file) {
      return new Response(JSON.stringify({ error: "No file provided" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const filename = file.name;
    const fileType = filename.split('.').pop()?.toLowerCase() || '';

    console.log(`Processing ${filename} (${fileType}, ${bytes.length} bytes)`);

    // Create document record
    const { data: doc, error: docError } = await supabase
      .from("documents")
      .insert({ filename, file_size: file.size, file_type: fileType, status: "processing" })
      .select()
      .single();

    if (docError) throw docError;

    // Upload file to storage (non-blocking, don't await)
    const storagePromise = supabase.storage
      .from("documents")
      .upload(`${doc.id}/${filename}`, bytes, {
        contentType: file.type || "application/octet-stream",
        upsert: true,
      });

    // Extract text
    let pages: { text: string; page: number }[] = [];
    const needsAI = ['pdf', 'ppt', 'pptx', 'doc', 'docx', 'xlsx', 'xls'].includes(fileType);

    if (needsAI && LOVABLE_API_KEY) {
      try {
        pages = await extractTextWithAI(bytes, filename, LOVABLE_API_KEY);
      } catch (err) {
        console.error("AI extraction failed:", err);
        // Fallback: extract printable text
        const rawText = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        const printable = rawText.replace(/[^\x20-\x7E\n\r\t]/g, ' ').replace(/\s{3,}/g, ' ').trim();
        if (printable.length > 100) {
          pages = [{ text: sanitizeText(printable.slice(0, 50000)), page: 1 }];
        }
      }
    } else {
      // Plain text files
      const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      pages = [{ text: sanitizeText(text), page: 1 }];
    }

    if (pages.length === 0 || pages.every(p => p.text.trim().length === 0)) {
      pages = [{ text: `Document: ${filename}. Content could not be parsed.`, page: 1 }];
    }

    // Chunk all pages
    const allChunks: { content: string; page: number; index: number }[] = [];
    let chunkIdx = 0;
    for (const page of pages) {
      const chunks = chunkText(page.text, chunkSize, chunkOverlap);
      for (const chunk of chunks) {
        allChunks.push({ content: sanitizeText(chunk), page: page.page, index: chunkIdx++ });
      }
    }

    // Insert all chunks in one batch (most docs have <100 chunks)
    const chunkRecords = allChunks.map(chunk => ({
      document_id: doc.id,
      content: chunk.content,
      page_number: chunk.page,
      chunk_index: chunk.index,
    }));

    // Insert in batches of 100
    for (let i = 0; i < chunkRecords.length; i += 100) {
      const batch = chunkRecords.slice(i, i + 100);
      const { error } = await supabase.from("chunks").insert(batch);
      if (error) console.error("Chunk insert error:", error);
    }

    // Wait for storage upload
    await storagePromise;

    // Update document status
    await supabase
      .from("documents")
      .update({ status: "ready", total_chunks: allChunks.length })
      .eq("id", doc.id);

    console.log(`Done: ${allChunks.length} chunks for ${filename}`);

    return new Response(
      JSON.stringify({
        status: "Document indexed successfully",
        document_id: doc.id,
        chunks: allChunks.length,
        pages: pages.length,
        filename,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error) {
    console.error("Ingest error:", error);
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : "Ingestion failed" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
