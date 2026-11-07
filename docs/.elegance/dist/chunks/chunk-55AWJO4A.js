import {
  Link_default
} from "./chunk-ADESIFDG.js";

// pages/components/nav.ts
var GITHUB_URL = "https://github.com/valdemar-dev/elegance-js";
var Navbar = component({ __id: "8xBIPlt",
  atoms: { pinned: false, menuOpen: false },
  onMount: (_, { pinned, menuOpen }) => {
    const handleScroll = () => {
      pinned.value = window.scrollY > 32;
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    handleScroll();
    const handleKeydown = (e) => {
      if (e.key === "Escape") menuOpen.value = false;
    };
    const handleClick = (e) => {
      if (!menuOpen.value) return;
      if (!e.target.closest(".nav")) menuOpen.value = false;
    };
    window.addEventListener("keydown", handleKeydown);
    document.addEventListener("click", handleClick);
    return () => {
      window.removeEventListener("scroll", handleScroll);
      window.removeEventListener("keydown", handleKeydown);
      document.removeEventListener("click", handleClick);
    };
  },
  onNavigate: (_, { menuOpen }) => {
    menuOpen.value = false;
  },
  view: ({ atoms: { pinned, menuOpen } }) => __tags.nav(
    { class: pinned.value ? "nav nav--pinned" : "nav", "aria-label": "Main navigation" },
    __tags.div(
      { class: "nav-wrap" },
      Link_default(
        { href: "/", class: "nav-logo" },
        __tags.svg(
          { width: 20, height: 20, viewBox: "0 0 24 24", "aria-hidden": "true" },
          __tags.polygon({ points: "12,1 23,12 12,23 1,12", fill: "none", stroke: "var(--amber)", "stroke-width": "1.5" }),
          __tags.circle({ cx: 12, cy: 12, r: 2.5, fill: "var(--amber)" })
        ),
        __tags.span({ class: "nav-wordmark" }, "ELEGANCE")
      ),
      __tags.div(
        { class: "nav-links" },
        Link_default({ href: "/#examples", class: "nav-link" }, "Examples"),
        Link_default({ href: "/speed", class: "nav-link nav-link--speed" }, "Speed"),
        Link_default({ href: "/docs/start/setup", class: "nav-link" }, "Docs"),
        __tags.a(
          {
            href: GITHUB_URL,
            class: "nav-gh",
            rel: "noopener noreferrer",
            target: "_blank",
            "aria-label": "Elegance on GitHub (opens in a new tab)"
          },
          __tags.svg(
            { width: 15, height: 15, viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": "true" },
            __tags.path({ d: "M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A11.02 11.02 0 0 0 24 12c0-6.63-5.37-12-12-12z" })
          ),
          __tags.span({ class: "nav-gh-label" }, "GitHub")
        )
      ),
      __tags.button(
        {
          class: `nav-toggle${menuOpen.value ? " nav-toggle--open" : ""}`,
          type: "button",
          "aria-label": menuOpen.value ? "Close menu" : "Open menu",
          "aria-expanded": String(menuOpen.value),
          "aria-controls": "mobile-nav",
          onclick: () => menuOpen.value = !menuOpen.value
        },
        menuOpen.value ? __tags.svg(
          { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "aria-hidden": "true" },
          __tags.line({ x1: 5, y1: 5, x2: 19, y2: 19 }),
          __tags.line({ x1: 19, y1: 5, x2: 5, y2: 19 })
        ) : __tags.svg(
          { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "aria-hidden": "true" },
          __tags.line({ x1: 3, y1: 6, x2: 21, y2: 6 }),
          __tags.line({ x1: 3, y1: 12, x2: 21, y2: 12 }),
          __tags.line({ x1: 3, y1: 18, x2: 21, y2: 18 })
        )
      )
    ),
    menuOpen.value ? __tags.div(
      { class: "nav-mobile", id: "mobile-nav" },
      Link_default({ href: "/#examples", class: "nav-mobile-link" }, "Examples"),
      Link_default({ href: "/speed", class: "nav-mobile-link" }, "Speed"),
      Link_default({ href: "/docs/start/setup", class: "nav-mobile-link" }, "Docs"),
      __tags.a(
        {
          href: GITHUB_URL,
          class: "nav-mobile-link nav-mobile-link--gh",
          rel: "noopener noreferrer",
          target: "_blank"
        },
        __tags.svg(
          { width: 16, height: 16, viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": "true" },
          __tags.path({ d: "M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A11.02 11.02 0 0 0 24 12c0-6.63-5.37-12-12-12z" })
        ),
        "GitHub",
        __tags.span({ class: "nav-mobile-ext", "aria-hidden": "true" }, "\u2197")
      )
    ) : null
  )
});

export {
  Navbar
};
