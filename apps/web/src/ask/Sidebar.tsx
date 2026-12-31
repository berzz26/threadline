import { setTheme, switchMap, syncUrl } from "../actions";
import * as S from "../state";
import { Icon } from "../ui/icons";
import { Select } from "../ui/Select";
import type { SavedChat } from "./types";

interface Props {
  chats: SavedChat[];
  activeId: string | null;
  open: boolean;
  onCloseMobile: () => void;
  onNewChat: () => void;
  onSelectChat: (id: string) => void;
  onDeleteChat: (id: string) => void;
  onOpenDiscover: () => void;
}

export function Sidebar({
  chats,
  activeId,
  open,
  onCloseMobile,
  onNewChat,
  onSelectChat,
  onDeleteChat,
  onOpenDiscover,
}: Props) {
  const m = S.meta.value;
  const theme = S.theme.value;

  const goMap = () => {
    S.appView.value = "map";
    syncUrl();
    onCloseMobile();
  };

  return (
    <>
      {open && <div class="ask-scrim" onClick={onCloseMobile} />}
      <aside class={`ask-sidebar${open ? " open" : ""}`} aria-label="Workspace navigation">
        <div class="ask-sb-brand">
          <span class="ask-logo" aria-hidden="true" />
          <span class="ask-brand-name">threadline</span>
          <button class="icon-btn ask-sb-close" aria-label="Close sidebar" onClick={onCloseMobile}>
            <Icon name="close" size={14} />
          </button>
        </div>

        {m && S.maps.value.length > 1 ? (
          <div class="ask-sb-switcher">
            <Select
              label="Choose archive"
              value={m.name}
              options={S.maps.value.map((x) => ({ value: x.name, label: x.short ?? x.label }))}
              onChange={(name) => switchMap(name)}
            />
          </div>
        ) : (
          <div class="ask-sb-archive">
            <span class="ask-sb-dot" />
            <span>{m ? `${m.papers.toLocaleString()} chats` : "Archive"}</span>
          </div>
        )}

        <nav class="ask-nav">
          <button type="button" class="ask-nav-item" onClick={goMap}>
            <Icon name="original" size={15} />
            <span>Map Atlas</span>
          </button>
          <button
            type="button"
            class={`ask-nav-item${!activeId && S.askTab.value === "explore" ? " active" : ""}`}
            onClick={() => {
              onNewChat();
              onCloseMobile();
            }}
          >
            <Icon name="chat" size={15} />
            <span>Ask</span>
            <span class="ask-pill-tag">New</span>
          </button>
          <button
            type="button"
            class="ask-nav-item"
            onClick={() => {
              onOpenDiscover();
              onCloseMobile();
            }}
          >
            <Icon name="discover" size={15} />
            <span>Discover</span>
          </button>
        </nav>

        <div class="ask-sb-section">
          <div class="ask-sb-label">
            <span>Recent chats</span>
            <button type="button" class="ask-sb-new" title="New chat" onClick={onNewChat}>
              <Icon name="plus" size={13} />
            </button>
          </div>
          <div class="ask-recent-list">
            {chats.length === 0 ? (
              <p class="ask-sb-empty">Your recall threads will appear here.</p>
            ) : (
              chats.slice(0, 18).map((c) => (
                <div key={c.id} class={`ask-recent-row${activeId === c.id ? " active" : ""}`}>
                  <button
                    type="button"
                    class="ask-recent-btn"
                    title={c.title}
                    onClick={() => {
                      onSelectChat(c.id);
                      onCloseMobile();
                    }}
                  >
                    <span class="ask-recent-title">{c.title}</span>
                  </button>
                  <button
                    type="button"
                    class="ask-recent-del"
                    aria-label="Delete chat"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteChat(c.id);
                    }}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        <div class="ask-sb-foot">
          <button
            type="button"
            class="ask-sb-theme"
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          >
            <Icon name={theme === "dark" ? "sun" : "moon"} size={14} />
            <span>{theme === "dark" ? "Light mode" : "Dark mode"}</span>
          </button>
          <button type="button" class="ask-sb-map-cta" onClick={goMap}>
            <span>Back to Atlas</span>
          </button>
        </div>
      </aside>
    </>
  );
}
