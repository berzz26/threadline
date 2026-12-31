export interface CardItem {
  pid: number;
  title: string;
  year: number;
  date: string;
  words: number;
  messages: number;
  model: string;
  area: number;
  areaName: string;
  groupName: string;
  snippet: string;
  x: number;
  y: number;
  lvl: number;
}

export interface TraceStep {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  durationMs: number;
  summary: string;
  pids: number[];
}

export interface ChatSource extends CardItem {
  cites: number;
  byline: string;
  read: boolean;
}

export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
  trace?: TraceStep[];
  sources?: ChatSource[];
  edges?: [number, number][];
  pinned?: { pid: number; title: string; area: number }[];
  model?: string;
  error?: boolean;
}

export interface SavedChat {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  turns: ChatTurn[];
}
