/**
 * #1815 / ADR-0194 — the per-call embedding-client source lives in
 * `@idaria/embeddings` so orchestrator-extras and the orchestrator share
 * one definition. Re-exported here for the existing imports.
 */
export type { EmbeddingClientSource } from '@idaria/embeddings';
export { currentEmbeddingClient } from '@idaria/embeddings';
