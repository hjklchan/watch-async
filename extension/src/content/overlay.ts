export class PlaybackOverlay {
  private element: HTMLDivElement | null = null;

  show(message: string, action?: () => Promise<void>): void {
    this.hide();
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;right:24px;bottom:32px;z-index:2147483647";
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = ":host{all:initial} .box{max-width:300px;background:#152237;color:#fff;padding:16px;border-radius:12px;box-shadow:0 4px 24px #0006;font:14px/1.6 system-ui} button{display:block;margin-top:10px;border:0;border-radius:6px;padding:9px 14px;cursor:pointer;background:#84ddca;color:#102821;font:inherit} p{margin:0}";
    const box = document.createElement("div");
    box.className = "box";
    const text = document.createElement("p");
    text.textContent = message;
    box.append(text);
    const button = document.createElement("button");
    button.textContent = action ? "点击开始播放" : "知道了";
    button.addEventListener("click", () => {
      if (!action) { this.hide(); return; }
      // Invoke immediately inside the video page's click handler for user activation.
      button.disabled = true;
      void action().then(() => this.hide()).catch((error: unknown) => {
        text.textContent = error instanceof Error ? error.message : "播放失败，请重试";
        button.disabled = false;
      });
    });
    box.append(button);
    shadow.append(style, box);
    document.documentElement.append(host);
    this.element = host;
  }

  hide(): void { this.element?.remove(); this.element = null; }
}
