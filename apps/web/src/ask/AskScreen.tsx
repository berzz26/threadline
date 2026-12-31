import { useEffect, useRef, useState } from "preact/hooks";
import { syncUrl } from "../actions";
import { BASE } from "../api";
import * as S from "../state";
import "./ask.css";
import { Composer, type PinnedRef } from "./Composer";
import { ExploreGrid } from "./ExploreGrid";
import { Header } from "./Header";
import { deleteChat, getChat, listChats, makeChatId, saveChat } from "./history";
import { HistoryTab } from "./HistoryTab";
import { Sidebar } from "./Sidebar";
import { ThreadView } from "./ThreadView";
import { TranscriptDrawer } from "./TranscriptDrawer";
import type { CardItem, ChatSource, ChatTurn, SavedChat, TraceStep } from "./types";

export function AskScreen() {
  const [chats, setChats] = useState<SavedChat[]>(() => listChats());
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [chatTitle, setChatTitle] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [liveTrace, setLiveTrace] = useState<TraceStep[]>([]);
  const [liveSources, setLiveSources] = useState<ChatSource[]>([]);
  const [liveEdges, setLiveEdges] = useState<[number, number][]>([]);
  const [pinned, setPinned] = useState<PinnedRef[]>([]);
  const [topic, setTopic] = useState("");
  const [yearFrom, setYearFrom] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [drawerCard, setDrawerCard] = useState<{ pid: number; title?: string; area?: number } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const activeId = S.activeChatId.value;
  const tab = S.askTab.value;

  // Hydrate saved chat if URL points at one.
  useEffect(() => {
    if (!activeId) {
      setTurns([]);
      setChatTitle(null);
      return;
    }
    const existing = getChat(activeId);
    if (existing) {
      setTurns(existing.turns);
      setChatTitle(existing.title);
    }
  }, [activeId]);

  useEffect(() => {
    if (turns.length || busy) {
      bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight, behavior: "smooth" });
    }
  }, [turns, busy, liveTrace.length]);

  const startNewChat = () => {
    abortRef.current?.abort();
    setBusy(false);
    setLiveTrace([]);
    setLiveSources([]);
    setLiveEdges([]);
    setTurns([]);
    setChatTitle(null);
    S.activeChatId.value = null;
    S.askTab.value = "explore";
    syncUrl();
  };

  const selectSavedChat = (id: string) => {
    abortRef.current?.abort();
    setBusy(false);
    setLiveTrace([]);
    S.activeChatId.value = id;
    syncUrl();
  };

  const handleDeleteChat = (id: string) => {
    const next = deleteChat(id);
    setChats(next);
    if (S.activeChatId.value === id) {
      startNewChat();
    }
  };

  const addPinned = (ref: PinnedRef) => {
    setPinned((prev) => {
      if (prev.some((p) => p.pid === ref.pid) || prev.length >= 3) return prev;
      return [...prev, ref];
    });
  };

  const removePinned = (pid: number) => {
    setPinned((prev) => prev.filter((p) => p.pid !== pid));
  };

  const openCard = (card: CardItem) => {
    setDrawerCard({ pid: card.pid, title: card.title, area: card.area });
  };

  const persist = (id: string, title: string, nextTurns: ChatTurn[]) => {
    const existing = getChat(id);
    const saved: SavedChat = {
      id,
      title,
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
      turns: nextTurns,
    };
    setChats(saveChat(saved));
  };

  const send = async (text: string) => {
    if (busy) return;
    const chatId = S.activeChatId.value ?? makeChatId();
    const title = chatTitle ?? text.slice(0, 80);
    if (!S.activeChatId.value) {
      S.activeChatId.value = chatId;
      setChatTitle(title);
      syncUrl();
    }

    const attached = pinned;
    const userTurn: ChatTurn = {
      role: "user",
      text,
      pinned: attached.length ? attached : undefined,
    };
    const nextTurns = [...turns, userTurn];
    setTurns(nextTurns);
    setPinned([]);
    setBusy(true);
    setLiveTrace([]);
    setLiveSources([]);
    setLiveEdges([]);

    const ctl = (abortRef.current = new AbortController());
    const collectedTrace: TraceStep[] = [];
    let answerText = "";
    let answerModel = "gemini-3.5-flash-lite";
    let sources: ChatSource[] = [];
    let edges: [number, number][] = [];

    try {
      const res = await fetch(`${BASE}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctl.signal,
        body: JSON.stringify({
          stream: true,
          messages: nextTurns.filter((t) => !t.error).map((t) => ({ role: t.role, text: t.text })),
          pinned_pids: attached.map((p) => p.pid),
          topic: topic || undefined,
          year_from: yearFrom ? Number(yearFrom) : undefined,
        }),
      });

      const contentType = res.headers.get("content-type") ?? "";
      if (!res.ok || !contentType.includes("text/event-stream")) {
        const raw = await res.text();
        let data: any = null;
        try {
          data = raw ? JSON.parse(raw) : null;
        } catch {}
        const msg =
          data?.error ??
          (res.status === 404
            ? "HTTP 404: Restart the server (make run api) to enable /api/chat."
            : raw
              ? `HTTP ${res.status}: ${raw.slice(0, 200)}`
              : `HTTP ${res.status}`);
        const errTurns: ChatTurn[] = [...nextTurns, { role: "assistant", text: msg, error: true }];
        setTurns(errTurns);
        persist(chatId, title, errTurns);
        return;
      }

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep = buffer.indexOf("\n\n");
        while (sep !== -1) {
          const chunk = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          let eventName = "message";
          const dataLines: string[] = [];
          for (const line of chunk.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length) {
            const payload = JSON.parse(dataLines.join("\n"));
            if (eventName === "trace") {
              collectedTrace.push(payload);
              setLiveTrace([...collectedTrace]);
            } else if (eventName === "answer") {
              answerText = String(payload.text ?? "");
              answerModel = String(payload.model ?? answerModel);
            } else if (eventName === "sources") {
              sources = Array.isArray(payload) ? payload : [];
              setLiveSources([...sources]);
            } else if (eventName === "edges") {
              edges = Array.isArray(payload) ? payload : [];
              setLiveEdges([...edges]);
            } else if (eventName === "error") {
              throw new Error(String(payload.error ?? "Chat error"));
            }
          }
          sep = buffer.indexOf("\n\n");
        }
      }

      const finalTurns: ChatTurn[] = [
        ...nextTurns,
        {
          role: "assistant",
          text: answerText || "No answer returned.",
          trace: collectedTrace,
          sources,
          edges,
          model: answerModel,
        },
      ];
      setTurns(finalTurns);
      persist(chatId, title, finalTurns);
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        setTurns(nextTurns);
        return;
      }
      const errTurns: ChatTurn[] = [
        ...nextTurns,
        { role: "assistant", text: `Request failed: ${String((err as Error).message ?? err)}`, error: true },
      ];
      setTurns(errTurns);
      persist(chatId, title, errTurns);
    } finally {
      setBusy(false);
      setLiveTrace([]);
      setLiveSources([]);
      setLiveEdges([]);
    }
  };

  const inThread = turns.length > 0 || busy;

  return (
    <div class="ask-shell" role="region" aria-label="Ask workspace">
      <Sidebar
        chats={chats}
        activeId={activeId}
        open={sidebarOpen}
        onCloseMobile={() => setSidebarOpen(false)}
        onNewChat={startNewChat}
        onSelectChat={selectSavedChat}
        onDeleteChat={handleDeleteChat}
        onOpenDiscover={() => {
          S.appView.value = "map";
          S.discoverOpen.value = true;
          syncUrl();
        }}
      />

      <div class="ask-main">
        <Header
          activeChatTitle={inThread ? chatTitle : null}
          onToggleSidebar={() => setSidebarOpen((o) => !o)}
          onNewChat={startNewChat}
        />

        <div class="ask-body" ref={bodyRef}>
          <div class="ask-body-inner">
            {inThread ? (
              <ThreadView
                turns={turns}
                busy={busy}
                liveTrace={liveTrace}
                liveSources={liveSources}
                liveEdges={liveEdges}
                onOpenCard={openCard}
                onAttachCard={(c) => addPinned({ pid: c.pid, title: c.title, area: c.area })}
              />
            ) : (
              <>
                <div class="ask-title-row">
                  <h1>Ask</h1>
                  <span class="ask-beta">threadline</span>
                </div>
                <div class="ask-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "explore"}
                    class={`ask-tab${tab === "explore" ? " on" : ""}`}
                    onClick={() => (S.askTab.value = "explore")}
                  >
                    Explore
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "history"}
                    class={`ask-tab${tab === "history" ? " on" : ""}`}
                    onClick={() => (S.askTab.value = "history")}
                  >
                    History
                  </button>
                </div>

                {tab === "explore" ? (
                  <ExploreGrid
                    onOpenCard={openCard}
                    onAttachCard={(c) => addPinned({ pid: c.pid, title: c.title, area: c.area })}
                  />
                ) : (
                  <HistoryTab
                    chats={chats}
                    onSelect={selectSavedChat}
                    onDelete={handleDeleteChat}
                  />
                )}
              </>
            )}
          </div>
        </div>

        <Composer
          showSuggestions={!inThread && tab === "explore"}
          busy={busy}
          pinned={pinned}
          topic={topic}
          yearFrom={yearFrom}
          onRemovePinned={removePinned}
          onAddPinned={addPinned}
          onTopicChange={setTopic}
          onYearChange={setYearFrom}
          onSend={send}
          onStop={() => abortRef.current?.abort()}
        />
      </div>

      {drawerCard && (
        <TranscriptDrawer
          pid={drawerCard.pid}
          title={drawerCard.title}
          area={drawerCard.area}
          onClose={() => setDrawerCard(null)}
          onAttach={() => {
            addPinned({ pid: drawerCard.pid, title: drawerCard.title ?? `Conversation #${drawerCard.pid}`, area: drawerCard.area ?? 0 });
            setDrawerCard(null);
          }}
        />
      )}
    </div>
  );
}
