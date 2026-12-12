(() => {
  "use strict";

  const timers = new WeakMap();
  let lastMessage = "";

  function legacyCopy(text) {
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
    document.body.append(field);
    field.select();
    try {
      return document.execCommand("copy");
    } finally {
      field.remove();
    }
  }

  function report(button, ok) {
    const tip = button.parentElement.querySelector(".copy-tip");
    if (!tip) return;
    clearTimeout(timers.get(button));
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");
    let message = ok ? "Copied" : "Copy failed";
    if (message === lastMessage) message += "\u00A0";
    lastMessage = message;
    tip.textContent = "";
    void button.offsetWidth;
    button.setAttribute(ok ? "data-copied" : "data-failed", "");
    requestAnimationFrame(() => {
      tip.textContent = message;
    });
    timers.set(
      button,
      setTimeout(() => {
        button.removeAttribute("data-copied");
        button.removeAttribute("data-failed");
        tip.textContent = "";
      }, 2000),
    );
  }

  async function copy(button, target) {
    if (!target) return;
    const text = (target.matches("pre, code") ? target.innerText : target.textContent).trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      report(button, true);
    } catch {
      try {
        if (!legacyCopy(text)) throw new Error("copy failed");
        report(button, true);
      } catch {
        report(button, false);
      }
    }
  }

  // Invoker Commands where available; a click fallback for older browsers.
  document.addEventListener(
    "command",
    (event) => {
      if (event.command !== "--copy") return;
      const target = document.getElementById(event.source.getAttribute("commandfor"));
      copy(event.source, target);
    },
    true,
  );

  if (!("CommandEvent" in window)) {
    document.addEventListener("click", (event) => {
      const button = event.target.closest('button[command="--copy"]');
      if (!button) return;
      const target = document.getElementById(button.getAttribute("commandfor"));
      copy(button, target);
    });
  }
})();
