// localStorage-backed chat history store for threadline Ask workspace.
import type { SavedChat } from "./types";

const STORAGE_KEY = "threadline.chats.v1";
const MAX_CHATS = 100;
const MAX_BYTES = 2 * 1024 * 1024;

function readAll(): SavedChat[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeAll(chats: SavedChat[]) {
  try {
    const sorted = [...chats].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CHATS);
    let json = JSON.stringify(sorted);
    while (json.length > MAX_BYTES && sorted.length > 1) {
      sorted.pop();
      json = JSON.stringify(sorted);
    }
    localStorage.setItem(STORAGE_KEY, json);
  } catch {}
}

export function listChats(): SavedChat[] {
  return readAll().sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getChat(id: string): SavedChat | null {
  return readAll().find((c) => c.id === id) ?? null;
}

export function saveChat(chat: SavedChat): SavedChat[] {
  const all = readAll();
  const idx = all.findIndex((c) => c.id === chat.id);
  if (idx >= 0) all[idx] = chat;
  else all.push(chat);
  writeAll(all);
  return listChats();
}

export function deleteChat(id: string): SavedChat[] {
  const next = readAll().filter((c) => c.id !== id);
  writeAll(next);
  return listChats();
}

export function renameChat(id: string, title: string): SavedChat[] {
  const clean = title.trim().slice(0, 120);
  if (!clean) return listChats();
  const all = readAll();
  const target = all.find((c) => c.id === id);
  if (target) {
    target.title = clean;
    target.updatedAt = Date.now();
    writeAll(all);
  }
  return listChats();
}

export function makeChatId(): string {
  return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}
