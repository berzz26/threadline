import { setTheme, syncUrl } from "../actions";
import * as S from "../state";
import { Icon } from "../ui/icons";

interface Props {
  activeChatTitle: string | null;
  onToggleSidebar: () => void;
  onNewChat: () => void;
}

export function Header({ activeChatTitle, onToggleSidebar, onNewChat }: Props) {
  const theme = S.theme.value;
  const tab = S.askTab.value;

  return (
    <header class="ask-header">
      <div class="ask-header-left">
        <button type="button" class="icon-btn ask-menu-btn" aria-label="Toggle sidebar" onClick={onToggleSidebar}>
          <Icon name="cites" size={15} />
        </button>
        <div class="ask-crumbs">
          <button type="button" class="ask-crumb-btn" onClick={onNewChat}>
            Ask
          </button>
          <span class="ask-crumb-sep">›</span>
          <span class="ask-crumb-cur">
            {activeChatTitle ? activeChatTitle : tab === "history" ? "History" : "Explore"}
          </span>
        </div>
      </div>

      <div class="ask-header-right">
        {activeChatTitle && (
          <button type="button" class="ask-top-btn" onClick={onNewChat}>
            <Icon name="plus" size={13} />
            <span>New chat</span>
          </button>
        )}
        <button
          type="button"
          class="ask-top-btn"
          onClick={() => {
            S.appView.value = "map";
            syncUrl();
          }}
        >
          <Icon name="original" size={14} />
          <span>Map</span>
        </button>
        <button
          type="button"
          class="icon-btn"
          aria-label="Toggle theme"
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
        >
          <Icon name={theme === "dark" ? "sun" : "moon"} size={15} />
        </button>
      </div>
    </header>
  );
}
