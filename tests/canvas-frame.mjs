// Compare the rendered canvas itself. DOM screenshots additionally wait for the
// browser compositor to stabilise, which is independent of our WebGL frame.
export async function canvasFrame(canvas) {
  return canvas.evaluate(async (el) => {
    await new Promise(requestAnimationFrame);
    const copy = document.createElement("canvas");
    copy.width = 128;
    copy.height = 80;
    const ctx = copy.getContext("2d");
    ctx.drawImage(el, 0, 0, copy.width, copy.height);
    return copy.toDataURL();
  });
}
