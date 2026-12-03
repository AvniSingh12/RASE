# RASE(Retrieval-Augmented Search Engine) - Document Search & Question Answering

RASE is a document-search and question-answering application that allows users to upload documents and ask questions about their content.

## Overview

The application combines a React-based interface, Supabase backend services, and an LLM-powered response-generation workflow.

## Features

- Document upload interface
- Document ingestion through Supabase Edge Functions
- Text extraction and chunking
- Keyword and phrase-based retrieval
- Relevance scoring and result ranking
- LLM-generated answers based on retrieved context
- Source references with document names and page numbers
- Configurable chunk size, overlap, and retrieval count

## Architecture

1. Users upload documents through the React interface.
2. The ingestion Edge Function processes documents and extracts text.
3. Text is divided into chunks.
4. Document metadata and chunks are stored using Supabase.
5. The query Edge Function retrieves relevant chunks using keyword and phrase matching.
6. Retrieved context is passed to an LLM.
7. The application returns an answer with source references.

## Tech Stack

- Frontend: React, TypeScript, Vite, Tailwind CSS
- Backend services: Supabase Edge Functions
- Database and Storage: Supabase
- AI integration: LLM API through Lovable AI Gateway
- Testing: Vitest

## Future Improvements

- Embedding-based vector retrieval
- Vector database integration
- Semantic reranking
- Retrieval-quality evaluation
- Authentication and access-control improvements
- Better error handling and production monitoring

## Repository

[GitHub Repository](https://github.com/AvniSingh12/RASE)
