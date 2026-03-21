import { useState, useRef, useCallback, useEffect } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Upload, Send, X, Github, Copy, Check, ExternalLink, ArrowDown } from "lucide-react";
import { toast } from "sonner";

interface Document {
  id: string;
  name: string;
  size: string;
  chunks: number;
  pages: number;
  status: "processing" | "ready" | "error";
}

interface Message {
  role: "user" | "assistant";
  content: string;
  sources?: string[];
  model?: string;
}

const FILE_ICONS: Record<string, string> = {
  pdf: "📕", ppt: "📙", pptx: "📙", doc: "📘", docx: "📘",
  txt: "📄", csv: "📊", xlsx: "📗", xls: "📗",
};

const ALLOWED_EXTENSIONS = [".pdf", ".ppt", ".pptx", ".doc", ".docx", ".txt", ".csv", ".xlsx", ".xls"];

const MODEL_OPTIONS = [
  { value: "google/gemini-3-flash-preview", label: "Gemini 3 Flash" },
  { value: "google/gemini-2.5-flash", label: "Gemini 2.5 Flash" },
  { value: "google/gemini-2.5-pro", label: "Gemini 2.5 Pro" },
  { value: "openai/gpt-5-mini", label: "GPT-5 Mini" },
];

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <button
      onClick={handleCopy}
      className="p-1 rounded-md text-primary-foreground/60 hover:text-primary-foreground hover:bg-primary-foreground/10 transition-all"
      title="Copy message"
    >
      {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
    </button>
  );
}

function SourceBadge({ source, docMap }: { source: string; docMap: Map<string, string> }) {
  const match = source.match(/^(.+?)\s*\(Page\s*(\d+)\)$/);
  const filename = match?.[1] || source;
  const page = match?.[2] ? parseInt(match[2]) : 1;

  const handleClick = async () => {
    // Find document ID by filename
    const docId = [...docMap.entries()].find(([, name]) => name === filename)?.[0];
    if (!docId) {
      toast.error("Document not found in storage");
      return;
    }
    const storagePath = `${docId}/${filename}`;
    const { data } = supabase.storage.from("documents").getPublicUrl(storagePath);
    if (data?.publicUrl) {
      // Open PDF at specific page
      const url = filename.toLowerCase().endsWith('.pdf')
        ? `${data.publicUrl}#page=${page}`
        : data.publicUrl;
      window.open(url, "_blank");
    } else {
      toast.error("Could not generate document URL");
    }
  };

  return (
    <button
      onClick={handleClick}
      className="inline-flex items-center gap-1 text-[0.7rem] font-mono bg-[hsl(var(--accent-light))] text-primary px-2.5 py-0.5 rounded-full border border-primary/20 hover:bg-primary/15 hover:border-primary/40 transition-all cursor-pointer"
    >
      📌 {source}
      <ExternalLink className="w-3 h-3 opacity-60" />
    </button>
  );
}

export default function Index() {
  const [docs, setDocs] = useState<Document[]>([]);
  const [docIdMap, setDocIdMap] = useState<Map<string, string>>(new Map()); // id -> filename
  const [messages, setMessages] = useState<Message[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [model, setModel] = useState("google/gemini-3-flash-preview");
  const [topK, setTopK] = useState(3);
  const [chunkSize, setChunkSize] = useState(500);
  const [chunkOverlap, setChunkOverlap] = useState(100);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chatAreaRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const [showScrollBtn, setShowScrollBtn] = useState(false);

  // Track scroll position to show/hide scroll-to-latest button
  useEffect(() => {
    const el = chatAreaRef.current;
    if (!el) return;
    const onScroll = () => {
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      setShowScrollBtn(distFromBottom > 300);
    };
    el.addEventListener("scroll", onScroll);
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  const scrollToLatest = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  const totalChunks = docs.reduce((s, d) => s + (d.status === "ready" ? d.chunks : 0), 0);
  const hasReady = docs.some(d => d.status === "ready");

  const handleFiles = useCallback(async (files: FileList | null) => {
    if (!files) return;
    const fileArr = Array.from(files).filter(file => {
      const ext = "." + file.name.split(".").pop()?.toLowerCase();
      if (!ALLOWED_EXTENSIONS.includes(ext)) {
        toast.error(`Unsupported file type: ${ext}`);
        return false;
      }
      return true;
    });

    // Add all docs as processing immediately
    const tempIds = fileArr.map(() => crypto.randomUUID());
    setDocs(prev => [
      ...prev,
      ...fileArr.map((file, i) => ({
        id: tempIds[i],
        name: file.name,
        size: (file.size / 1024).toFixed(1) + " KB",
        chunks: 0,
        pages: 0,
        status: "processing" as const,
      })),
    ]);

    // Upload ALL files in parallel
    const uploadPromises = fileArr.map(async (file, i) => {
      const tempId = tempIds[i];
      try {
        const formData = new FormData();
        formData.append("file", file);
        formData.append("chunk_size", chunkSize.toString());
        formData.append("chunk_overlap", chunkOverlap.toString());

        const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
        const anonKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

        const response = await fetch(`${supabaseUrl}/functions/v1/ingest`, {
          method: "POST",
          headers: { "apikey": anonKey, "Authorization": `Bearer ${anonKey}` },
          body: formData,
        });

        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          throw new Error(errData.error || `Upload failed (${response.status})`);
        }

        const data = await response.json();
        const docId = data.document_id || tempId;

        setDocs(prev =>
          prev.map(d =>
            d.id === tempId
              ? { ...d, id: docId, status: "ready", chunks: data.chunks || 0, pages: data.pages || 0 }
              : d
          )
        );
        setDocIdMap(prev => new Map(prev).set(docId, file.name));
        toast.success(`${file.name} indexed: ${data.chunks} chunks`);
      } catch (err) {
        console.error("Upload error:", err);
        setDocs(prev => prev.map(d => (d.id === tempId ? { ...d, status: "error" } : d)));
        toast.error(`Failed to process ${file.name}`);
      }
    });

    await Promise.all(uploadPromises);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, [chunkSize, chunkOverlap]);

  const removeDoc = (id: string) => {
    setDocs(prev => prev.filter(d => d.id !== id));
  };

  const handleQuery = async () => {
    const q = query.trim();
    if (!q || isLoading) return;

    setQuery("");
    setMessages(prev => [...prev, { role: "user", content: q }]);
    setIsLoading(true);

    try {
      const { data, error } = await supabase.functions.invoke("query", {
        body: { query: q, top_k: topK, model },
      });

      if (error) throw error;

      setMessages(prev => [
        ...prev,
        {
          role: "assistant",
          content: data.answer || "No answer generated.",
          sources: data.sources || [],
          model: MODEL_OPTIONS.find(m => m.value === model)?.label || model,
        },
      ]);
    } catch (err) {
      console.error("Query error:", err);
      setMessages(prev => [
        ...prev,
        { role: "assistant", content: "Error generating answer. Please try again." },
      ]);
      toast.error("Query failed");
    } finally {
      setIsLoading(false);
    }

    setTimeout(() => messagesEndRef.current?.scrollIntoView({ behavior: "smooth" }), 100);
  };

  const getFileIcon = (name: string) => {
    const ext = name.split(".").pop()?.toLowerCase() || "";
    return FILE_ICONS[ext] || "📄";
  };

  const sliderPct = (val: number, min: number, max: number) => ((val - min) / (max - min)) * 100;

  return (
    <div className="flex flex-col h-screen overflow-hidden">
      {/* Header */}
      <header className="h-14 bg-[hsl(var(--surface))] border-b flex items-center justify-between px-6 shrink-0 z-10">
        <div className="flex items-center gap-3.5">
          <div className="w-9 h-9 bg-primary rounded-[10px] flex items-center justify-center text-primary-foreground text-base shrink-0 font-bold tracking-tight">
            R
          </div>
          <div className="leading-tight">
            <div className="text-[0.95rem] font-semibold tracking-wide">RASE</div>
            <div className="text-[0.72rem] text-muted-foreground flex gap-1.5 items-center">
              <span>Retrieval-Augmented</span>
              <span className="text-muted-foreground/40">·</span>
              <span>Search Engine</span>
            </div>
          </div>
        </div>
        <button
          className="w-[34px] h-[34px] border rounded-lg flex items-center justify-center text-muted-foreground hover:bg-[hsl(var(--surface2))] transition-all"
          onClick={() => window.open("https://github.com", "_blank")}
        >
          <Github className="w-4 h-4" />
        </button>
      </header>

      {/* Main */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left Panel */}
        <div className="flex-1 flex flex-col overflow-hidden relative">
          <div className="flex-1 overflow-y-auto flex flex-col items-center pt-8 px-6 gap-5" ref={chatAreaRef}>
            {/* Upload Zone */}
            <div
              className={`w-full max-w-[560px] border-[1.5px] border-dashed rounded-2xl bg-[hsl(var(--surface))] p-10 flex flex-col items-center gap-2.5 cursor-pointer transition-all text-center ${
                dragOver ? "border-primary bg-[hsl(var(--accent-light))]" : "border-[hsl(var(--border-strong))]"
              } hover:border-primary hover:bg-[hsl(var(--accent-light))]`}
              onClick={() => fileInputRef.current?.click()}
              onDragOver={e => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={e => { e.preventDefault(); setDragOver(false); handleFiles(e.dataTransfer.files); }}
            >
              <div className="w-[60px] h-[60px] bg-[hsl(var(--accent-light))] rounded-full flex items-center justify-center mb-1">
                <Upload className="w-7 h-7 text-primary" />
              </div>
              <div className="text-[0.95rem] font-semibold">Drop files here or click to browse</div>
              <div className="text-[0.8rem] text-muted-foreground">PDF, PPTX, DOCX, Word, Excel, TXT • Max 50MB each</div>
              <div className="flex flex-wrap gap-1.5 justify-center mt-2.5">
                {[
                  { label: "PDF", color: "0 84% 60%" },
                  { label: "PPTX", color: "24 95% 53%" },
                  { label: "DOCX", color: "217 91% 60%" },
                  { label: "XLSX", color: "142 71% 45%" },
                  { label: "TXT", color: "215 14% 34%" },
                  { label: "CSV", color: "215 14% 34%" },
                ].map(f => (
                  <span
                    key={f.label}
                    className="text-[0.68rem] px-2.5 py-0.5 rounded-full font-semibold"
                    style={{
                      background: `hsla(${f.color} / 0.08)`,
                      color: `hsl(${f.color})`,
                      border: `1px solid hsla(${f.color} / 0.2)`,
                    }}
                  >
                    {f.label}
                  </span>
                ))}
              </div>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              accept=".pdf,.ppt,.pptx,.doc,.docx,.txt,.csv,.xlsx,.xls"
              multiple
              onChange={e => handleFiles(e.target.files)}
            />

            {/* Document List */}
            {docs.length > 0 && (
              <div className="w-full max-w-[560px] flex flex-col gap-2">
                {docs.map(doc => (
                  <div key={doc.id} className="animate-slide-in bg-[hsl(var(--surface))] border rounded-[10px] p-3 px-4 flex items-center gap-3">
                    <span className="text-lg">{getFileIcon(doc.name)}</span>
                    <div className="flex-1 min-w-0">
                      <div className="text-[0.85rem] font-medium truncate">{doc.name}</div>
                      <div className="text-[0.72rem] text-muted-foreground font-mono mt-0.5">
                        {doc.name.split(".").pop()?.toUpperCase()} · {doc.size} · {doc.chunks} chunks
                      </div>
                    </div>
                    <span
                      className={`text-[0.7rem] font-semibold px-2.5 py-0.5 rounded-full whitespace-nowrap ${
                        doc.status === "processing"
                          ? "bg-[hsl(var(--warning-light))] text-[hsl(24,95%,41%)] animate-pulse-custom"
                          : doc.status === "ready"
                          ? "bg-[hsl(var(--success-light))] text-[hsl(var(--success-foreground))]"
                          : "bg-destructive/10 text-destructive"
                      }`}
                    >
                      {doc.status === "processing" ? "⟳ Processing" : doc.status === "ready" ? "✓ Ready" : "✕ Error"}
                    </span>
                    <button
                      className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 p-1 rounded transition-all"
                      onClick={e => { e.stopPropagation(); removeDoc(doc.id); }}
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Empty State */}
            {messages.length === 0 && (
              <div className="w-full max-w-[560px] bg-[hsl(var(--surface))] border rounded-2xl p-10 text-center flex flex-col items-center gap-3">
                <div className="w-[60px] h-[60px] bg-[hsl(var(--accent-light))] rounded-full flex items-center justify-center text-2xl">
                  🤖
                </div>
                <div className="text-base font-semibold">Ask anything about your documents</div>
                <div className="text-[0.83rem] text-muted-foreground leading-relaxed max-w-[300px]">
                  Upload PDF documents first, then ask questions about their content.
                </div>
              </div>
            )}

            {/* Messages */}
            <div className="w-full max-w-[560px] flex flex-col gap-4 pb-4">
              {messages.map((msg, i) => (
                <div key={i} className={`animate-slide-in flex flex-col gap-1 ${msg.role === "user" ? "items-end" : "items-start"}`}>
                  <div
                    className={`max-w-[90%] px-4 py-3 rounded-[14px] text-[0.88rem] leading-relaxed group relative ${
                      msg.role === "user"
                        ? "bg-primary text-primary-foreground rounded-br-[4px]"
                        : "bg-[hsl(var(--surface))] border rounded-bl-[4px]"
                    }`}
                  >
                    {msg.role === "user" && (
                      <div className="absolute -top-1 -right-1 opacity-0 group-hover:opacity-100 transition-opacity">
                        <CopyButton text={msg.content} />
                      </div>
                    )}
                    <div className="whitespace-pre-wrap">{msg.content}</div>
                    {msg.sources && msg.sources.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 mt-2">
                        {msg.sources.map((s, j) => (
                          <SourceBadge key={j} source={s} docMap={docIdMap} />
                        ))}
                      </div>
                    )}
                  </div>
                  {msg.role === "assistant" && msg.model && (
                    <div className="text-[0.7rem] text-muted-foreground px-1">{msg.model}</div>
                  )}
                </div>
              ))}

              {isLoading && (
                <div className="animate-slide-in flex items-start">
                  <div className="flex items-center gap-1.5 text-[0.82rem] text-muted-foreground px-3.5 py-2.5 bg-[hsl(var(--surface))] border rounded-xl rounded-bl-[4px]">
                    <div className="flex gap-0.5">
                      {[0, 1, 2].map(i => (
                        <span
                          key={i}
                          className="inline-block w-[5px] h-[5px] bg-primary rounded-full animate-bounce-dot"
                          style={{ animationDelay: `${i * 0.2}s` }}
                        />
                      ))}
                    </div>
                    Generating answer...
                  </div>
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>
          </div>

          {/* Scroll to latest button */}
          {showScrollBtn && messages.length > 0 && (
            <button
              onClick={scrollToLatest}
              className="absolute bottom-24 left-1/2 -translate-x-1/2 z-20 bg-primary text-primary-foreground px-4 py-2 rounded-full shadow-lg flex items-center gap-2 text-[0.8rem] font-medium hover:opacity-90 transition-all"
            >
              <ArrowDown className="w-4 h-4" />
              Latest
            </button>
          )}


          {/* Input Bar */}
          <div className="p-4 pb-5 shrink-0 flex justify-center">
            <div className="w-full max-w-[560px] bg-[hsl(var(--surface))] border-2 border-primary rounded-[14px] flex items-center gap-2 pl-4 pr-2 py-2 shadow-[0_0_0_4px_hsla(var(--primary)/0.08)]">
              <input
                type="text"
                value={query}
                onChange={e => setQuery(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleQuery(); } }}
                placeholder={hasReady ? "Ask a question about your documents..." : "Upload documents first..."}
                disabled={!hasReady}
                className="flex-1 bg-transparent border-none outline-none text-[0.88rem] text-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed font-[inherit]"
              />
              <button
                disabled={!hasReady || isLoading || !query.trim()}
                onClick={handleQuery}
                className="w-9 h-9 bg-primary rounded-[10px] flex items-center justify-center text-primary-foreground shrink-0 transition-all hover:opacity-90 hover:scale-105 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Send className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {/* Right Panel */}
        <div className="w-[380px] bg-[hsl(var(--surface))] border-l flex flex-col overflow-y-auto shrink-0 hidden lg:flex">
          <div className="px-7 pt-5 pb-4 border-b flex items-center gap-2.5">
            <span className="text-[0.95rem] font-semibold">Configuration</span>
          </div>

          {/* Stats */}
          <div className="grid grid-cols-3 gap-2.5 px-7 pt-5">
            {[
              { icon: "🗃️", value: docs.length, label: "Documents" },
              { icon: "🔗", value: totalChunks, label: "Chunks" },
              { icon: "🌐", value: 768, label: "Dims" },
            ].map(stat => (
              <div key={stat.label} className="bg-[hsl(var(--surface2))] border rounded-[10px] p-3 text-center">
                <div className="text-base text-primary mb-1">{stat.icon}</div>
                <div className="text-[1.15rem] font-bold font-mono">{stat.value}</div>
                <div className="text-[0.65rem] font-semibold tracking-wider uppercase text-muted-foreground mt-0.5">{stat.label}</div>
              </div>
            ))}
          </div>

          <hr className="border-t mx-7 mt-4" />

          {/* LLM Model */}
          <div className="px-7 pt-4">
            <div className="text-[0.78rem] font-semibold text-muted-foreground mb-2">LLM Model</div>
            <select
              value={model}
              onChange={e => setModel(e.target.value)}
              className="w-full p-2.5 px-3 border rounded-lg bg-[hsl(var(--surface2))] text-[0.83rem] outline-none cursor-pointer appearance-none transition-colors focus:border-primary"
            >
              {MODEL_OPTIONS.map(m => (
                <option key={m.value} value={m.value}>{m.label}</option>
              ))}
            </select>
          </div>

          {/* Top-K */}
          <div className="px-7 pt-3.5">
            <div className="text-[0.78rem] font-semibold text-muted-foreground mb-2 flex justify-between">
              Top-K Results
              <span className="font-mono text-primary">{topK}</span>
            </div>
            <input
              type="range"
              min={1}
              max={20}
              value={topK}
              onChange={e => setTopK(Number(e.target.value))}
              className="w-full"
              style={{ "--pct": `${sliderPct(topK, 1, 20)}%` } as React.CSSProperties}
            />
          </div>

          {/* Chunk Size */}
          <div className="px-7 pt-3.5">
            <div className="text-[0.78rem] font-semibold text-muted-foreground mb-2 flex justify-between">
              Chunk Size
              <span className="font-mono text-primary">{chunkSize}</span>
            </div>
            <input
              type="range"
              min={100}
              max={2000}
              step={50}
              value={chunkSize}
              onChange={e => setChunkSize(Number(e.target.value))}
              className="w-full"
              style={{ "--pct": `${sliderPct(chunkSize, 100, 2000)}%` } as React.CSSProperties}
            />
          </div>

          {/* Chunk Overlap */}
          <div className="px-7 pt-3.5">
            <div className="text-[0.78rem] font-semibold text-muted-foreground mb-2 flex justify-between">
              Chunk Overlap
              <span className="font-mono text-primary">{chunkOverlap}</span>
            </div>
            <input
              type="range"
              min={0}
              max={500}
              step={10}
              value={chunkOverlap}
              onChange={e => setChunkOverlap(Number(e.target.value))}
              className="w-full"
              style={{ "--pct": `${sliderPct(chunkOverlap, 0, 500)}%` } as React.CSSProperties}
            />
          </div>

          <hr className="border-t mx-7 mt-4" />
          <div className="px-7 mt-3.5 text-[0.68rem] font-bold tracking-widest uppercase text-muted-foreground">
            Stack
          </div>
          <div className="flex flex-wrap gap-1.5 px-7 pt-3 pb-6">
            {["pgvector", "Gemini", "LangChain", "Supabase", "React"].map(pill => (
              <span
                key={pill}
                className="text-[0.72rem] font-medium px-3 py-1 bg-[hsl(var(--accent-light))] text-primary rounded-full border border-primary/15"
              >
                {pill}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
