export const IMPORT_LIMIT = 8 * 1024 * 1024;

export interface ImportPreview {
  nodes: number;
  skippedNodes: number;
  edges: number;
  skippedEdges: number;
  guardrails: number;
  warnings: string[];
  warningCount: number;
  receipt: string;
}
