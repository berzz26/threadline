// A drop-down in the app's own dress: the browser's menu cannot be styled, and
// looks like another program's. A button showing the current choice opens a
// list under it; it is a listbox to assistive technology and works from the
// keyboard like a native one (arrows, Home/End, Enter, Escape, type to jump).
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon } from "./icons";

export interface Option<T> {
  value: T;
  label: string;
}

let ids = 0;

export function Select<T extends string | number>({ value, options, onChange, label, variant = "field", onPreview }: {
  value: T;
  options: Option<T>[];
  onChange: (v: T) => void;
  /** Preview a highlighted choice until the list closes or focus leaves. */
  onPreview?: (v: T | null) => void;
  label: string;
  /** A boxed field, a bare label on the bar, or a map style with its icon. */
  variant?: "field" | "bare" | "style";
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLUListElement>(null);
  const id = useRef(`sel-${++ids}`).current;
  const typed = useRef({ text: "", at: 0 });
  const cur = Math.max(0, options.findIndex((o) => o.value === value));
  const preview = open ? options[active]?.value ?? null : null;
  useEffect(() => {
    onPreview?.(preview);
  }, [preview, onPreview]);
  useEffect(() => () => onPreview?.(null), [onPreview]);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [open]);

  // keep the option the keyboard is on in sight
  useEffect(() => {
    if (open) (menu.current?.children[active] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const show = () => {
    // Safari doesn't focus a clicked button. Keep Escape and arrow keys
    // with the open list even when the pointer opened it.
    button.current?.focus({ preventScroll: true });
    setActive(cur);
    setOpen(true);
  };
  const choose = (i: number) => {
    setOpen(false);
    // Choosing Tide again also returns from a numeric arrangement to the streams.
    if (options[i] && (variant === "style" || options[i].value !== value)) onChange(options[i].value);
  };
  const key = (e: KeyboardEvent) => {
    const n = options.length;
    let used = true;
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") show();
      else used = false;
    } else if (e.key === "Escape" || e.key === "Tab") {
      setOpen(false);
      used = e.key === "Escape";
    } else if (e.key === "ArrowDown") setActive((active + 1) % n);
    else if (e.key === "ArrowUp") setActive((active + n - 1) % n);
    else if (e.key === "Home") setActive(0);
    else if (e.key === "End") setActive(n - 1);
    else if (e.key === "Enter" || e.key === " ") choose(active);
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      // type the start of a name to jump to it
      const t = typed.current;
      const now = performance.now();
      t.text = (now - t.at < 700 ? t.text : "") + e.key.toLowerCase();
      t.at = now;
      const hit = options.findIndex((o) => o.label.toLowerCase().startsWith(t.text));
      if (hit >= 0) setActive(hit);
    } else used = false;
    if (used) {
      // the map has shortcuts on these keys too: they are ours while the list has them
      e.preventDefault();
      e.stopPropagation();
    }
  };

  return (
    <div class={`select ${variant}${open ? " open" : ""}`} ref={root}>
      <button
        ref={button}
        type="button"
        class="select-btn"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={id}
        aria-activedescendant={open ? `${id}-${active}` : undefined}
        aria-label={label}
        data-tip={variant === "style" && !open ? "Map style  [ ]" : undefined}
        data-tip-pos="bottom-end"
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={key}
      >
        {variant === "style" && <i class="sample" data-style={value}><Icon name={String(value)} size={17} weight={1.35} /></i>}
        <span class="select-val">{options[cur]?.label}</span>
        <Icon name="down" size={14} />
      </button>
      {open && (
        <ul class="select-menu" role="listbox" id={id} aria-label={label} ref={menu}>
          {options.map((o, i) => (
            <li
              key={o.value}
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === cur}
              class={`${i === active ? "active" : ""}${i === cur ? " on" : ""}`}
              onPointerMove={(e) => e.pointerType !== "touch" && i !== active && setActive(i)}
              onClick={() => choose(i)}
            >
              {variant === "style" && <i class="sample" data-style={o.value}><Icon name={String(o.value)} size={17} weight={1.35} /></i>}
              <span>{o.label}</span>
              {i === cur && <Icon name="check" size={14} weight={1.7} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
