import { Dialog } from "@kobalte/core/dialog";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { Tooltip } from "@kobalte/core/tooltip";
import { For, Show, type JSX } from "solid-js";
import { Icon, type IconName } from "./ui";

/**
 * Accessible building blocks on top of Kobalte: focus-trapped dialogs, keyboard-driven
 * menus, and tooltips. Styling stays ours (styles.css); Kobalte owns roles, focus and keys.
 */

export function Modal(props: {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Shown as a visible header; when absent the title is announced but not drawn. */
  heading?: boolean;
  eyebrow?: string;
  class?: string;
  placement?: "center" | "top";
  closeLabel?: string;
  children: JSX.Element;
  footer?: JSX.Element;
}) {
  return <Dialog open={props.open} onOpenChange={(open) => { if (!open) props.onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay class="dialog-overlay" />
      <div class="dialog-positioner" classList={{ top: props.placement === "top" }}>
        <Dialog.Content class={`dialog ${props.class ?? ""}`}>
          <Show when={props.heading !== false} fallback={<Dialog.Title class="visually-hidden">{props.title}</Dialog.Title>}>
            <header class="dialog-head">
              <div><Show when={props.eyebrow}><span class="eyebrow">{props.eyebrow}</span></Show><Dialog.Title as="h2">{props.title}</Dialog.Title></div>
              <Dialog.CloseButton class="icon-button" aria-label={props.closeLabel ?? "Close"}><Icon name="close" size={16} /></Dialog.CloseButton>
            </header>
          </Show>
          {props.children}
          <Show when={props.footer}><footer class="dialog-foot">{props.footer}</footer></Show>
        </Dialog.Content>
      </div>
    </Dialog.Portal>
  </Dialog>;
}

/** An icon-only button with a real accessible name and a hover/focus tooltip. */
export function IconButton(props: { label: string; icon: IconName; size?: number; onClick?: (event: MouseEvent) => void; class?: string; disabled?: boolean; tip?: string; placement?: "top" | "bottom" | "right" | "left"; kbd?: string; filled?: boolean; pressed?: boolean }) {
  return <Tooltip openDelay={350} closeDelay={0} placement={props.placement ?? "top"} gutter={6}>
    <Tooltip.Trigger class={`icon-button ${props.class ?? ""}`} aria-label={props.label} aria-pressed={props.pressed} disabled={props.disabled} onClick={(event: MouseEvent) => props.onClick?.(event)}>
      <Icon name={props.icon} size={props.size ?? 16} filled={props.filled} />
    </Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Content class="tooltip">{props.tip ?? props.label}<Show when={props.kbd}><kbd>{props.kbd}</kbd></Show></Tooltip.Content></Tooltip.Portal>
  </Tooltip>;
}

/** Wrap any focusable element in a tooltip without changing its role. */
export function Tip(props: { text: string; children: JSX.Element; placement?: "top" | "bottom" | "right" | "left" }) {
  return <Tooltip openDelay={350} closeDelay={0} placement={props.placement ?? "top"} gutter={6}>
    <Tooltip.Trigger as="span" class="tip-anchor">{props.children}</Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Content class="tooltip">{props.text}</Tooltip.Content></Tooltip.Portal>
  </Tooltip>;
}

export interface MenuEntry {
  label: string;
  icon?: IconName;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  onSelect?: () => void;
  /** A nested menu; `onSelect` is ignored when present. */
  items?: MenuEntry[];
}
export type MenuItems = (MenuEntry | "divider" | { group: string })[];

/** A dropdown menu with arrow-key navigation, typeahead, and Escape to close. */
export function Menu(props: { label: string; trigger: JSX.Element; triggerClass?: string; items: MenuItems; placement?: "bottom-end" | "bottom-start" | "top-start" | "top-end" | "right-end"; header?: JSX.Element; class?: string; onOpenChange?: (open: boolean) => void }) {
  // Non-modal: a modal menu sets `pointer-events: none` on <body>, and when an item navigates
  // away mid-exit-animation that style can stick, leaving the whole page unclickable.
  return <DropdownMenu modal={false} placement={props.placement ?? "bottom-end"} gutter={6} onOpenChange={props.onOpenChange}>
    <DropdownMenu.Trigger class={props.triggerClass ?? "icon-button"} aria-label={props.label}>{props.trigger}</DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content class={`menu ${props.class ?? ""}`}>
        {props.header}
        <MenuList items={props.items} />
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu>;
}

function MenuList(props: { items: MenuItems }) {
  return <For each={props.items}>{(entry) => entry === "divider" ? <DropdownMenu.Separator class="menu-divider" /> : "group" in entry ? <div class="menu-label" role="presentation">{entry.group}</div> : <MenuRow entry={entry} />}</For>;
}

function MenuRow(props: { entry: MenuEntry }) {
  const entry = props.entry;
  const body = <>
    <Show when={entry.icon} fallback={<span class="menu-icon-space" />}><Icon name={entry.icon!} size={16} /></Show>
    <span class="menu-text">{entry.label}</span>
    <Show when={entry.hint}><span class="menu-hint" aria-hidden="true">{entry.hint}</span></Show>
  </>;
  if (entry.items) return <DropdownMenu.Sub overlap gutter={4}>
    <DropdownMenu.SubTrigger class="menu-item" disabled={entry.disabled}>{body}<Icon name="chevron" size={14} class="menu-caret" /></DropdownMenu.SubTrigger>
    <DropdownMenu.Portal><DropdownMenu.SubContent class="menu"><MenuList items={entry.items} /></DropdownMenu.SubContent></DropdownMenu.Portal>
  </DropdownMenu.Sub>;
  if (entry.checked !== undefined) return <DropdownMenu.CheckboxItem class="menu-item" classList={{ danger: entry.danger }} closeOnSelect checked={entry.checked} disabled={entry.disabled} onChange={() => entry.onSelect?.()}>
    {body}<span class="menu-check" classList={{ on: entry.checked }} aria-hidden="true"><span /></span>
  </DropdownMenu.CheckboxItem>;
  return <DropdownMenu.Item class="menu-item" classList={{ danger: entry.danger }} disabled={entry.disabled} onSelect={() => entry.onSelect?.()}>{body}</DropdownMenu.Item>;
}
