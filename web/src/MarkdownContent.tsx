import { createContext, createEffect, onCleanup, useContext } from "solid-js";
import type { DugixApi } from "./api";
import { markdown } from "./markdown";

export const MediaContext = createContext<{ api: DugixApi; space: () => string | undefined; showReasoning: () => boolean }>();

const MAX_IMAGE_CACHE = 64;
const imageCache = new Map<string, string>();
const imageInFlight = new Map<string, Promise<string>>();

function getCachedImage(key: string): string | undefined {
  const existing = imageCache.get(key);
  if (!existing) return undefined;
  imageCache.delete(key);
  imageCache.set(key, existing);
  return existing;
}

function setCachedImage(key: string, url: string) {
  if (imageCache.has(key)) imageCache.delete(key);
  imageCache.set(key, url);
  while (imageCache.size > MAX_IMAGE_CACHE) {
    const oldest = imageCache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = imageCache.get(oldest);
    imageCache.delete(oldest);
    if (evicted?.startsWith("blob:")) URL.revokeObjectURL(evicted);
  }
}

function fetchSpaceImage(api: DugixApi, space: string, name: string): Promise<string> {
  const key = `${space}\0${name}`;
  const cached = getCachedImage(key);
  if (cached) return Promise.resolve(cached);
  const pending = imageInFlight.get(key);
  if (pending) return pending;
  const query = new URLSearchParams({ space_id: space, kind: "image", name });
  const promise = api.binary(`/v1/media/blob?${query}`).then((blob) => {
    const url = URL.createObjectURL(blob);
    setCachedImage(key, url);
    return url;
  }).finally(() => {
    imageInFlight.delete(key);
  });
  imageInFlight.set(key, promise);
  return promise;
}

/** Resolve local image references through authenticated requests, open external
 * links safely, and equip fenced code blocks with one-click copy controls. */
export function MarkdownContent(props: { content: string }) {
  const media = useContext(MediaContext);
  let container!: HTMLDivElement;
  createEffect(() => {
    const html = markdown(props.content);
    const space = media?.space();
    let disposed = false;
    const timers: number[] = [];
    container.innerHTML = html;

    for (const anchor of container.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      const href = anchor.getAttribute("href") ?? "";
      if (/^https?:\/\//i.test(href)) {
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
      }
    }

    for (const pre of container.querySelectorAll("pre")) {
      const code = pre.querySelector("code");
      if (!code) continue;
      const langMatch = code.className.match(/language-([\w+-]+)/i);
      const lang = langMatch?.[1] ?? "code";
      pre.classList.add("has-code-bar");
      const bar = document.createElement("div");
      bar.className = "code-bar";
      const label = document.createElement("span");
      label.textContent = lang;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "code-copy";
      button.setAttribute("aria-label", "Copy code");
      button.textContent = "Copy";
      button.addEventListener("click", () => {
        const text = code.textContent ?? "";
        void navigator.clipboard?.writeText(text).then(() => {
          if (disposed) return;
          button.textContent = "Copied";
          button.classList.add("copied");
          const timer = window.setTimeout(() => {
            if (disposed) return;
            button.textContent = "Copy";
            button.classList.remove("copied");
          }, 1500);
          timers.push(timer);
        }).catch(() => undefined);
      });
      bar.append(label, button);
      pre.insertBefore(bar, pre.firstChild);
    }

    if (media && space) {
      for (const element of container.querySelectorAll("img")) {
        const source = element.getAttribute("src") ?? "";
        if (!source || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(source)) continue;
        let name: string;
        try { name = decodeURIComponent(source.replace(/^\.\//, "")); } catch { continue; }
        if (name.includes("/") || name.includes("\\")) continue;
        const cached = getCachedImage(`${space}\0${name}`);
        if (cached) {
          element.src = cached;
          continue;
        }
        element.removeAttribute("src");
        void fetchSpaceImage(media.api, space, name).then((url) => {
          if (!disposed) element.src = url;
        }).catch(() => { if (!disposed) element.title = "Image unavailable in this space"; });
      }
    }
    onCleanup(() => {
      disposed = true;
      timers.forEach((id) => window.clearTimeout(id));
    });
  });
  return <div class="markdown" ref={container} />;
}
