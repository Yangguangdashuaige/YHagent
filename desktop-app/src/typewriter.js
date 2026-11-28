window.createPetTypewriter = function createPetTypewriter(write) {
  let key;
  let target = '';
  let shown = '';
  let characters = [];
  let count = 0;
  let timer;

  function draw() {
    const remaining = characters.length - count;
    count += Math.min(remaining, Math.max(1, Math.ceil(remaining / 36)));
    shown = characters.slice(0, count).join('');
    write(shown);
    timer = count < characters.length ? setTimeout(draw, 22) : undefined;
  }

  return {
    set(value, nextKey, animate = true) {
      if (target === value && key === nextKey && (animate || shown === value)) return;
      clearTimeout(timer);
      if (!animate || !value) {
        key = nextKey;
        shown = target = value;
        write(value);
        return;
      }
      if (key !== nextKey || !value.startsWith(shown)) {
        shown = '';
        write(shown);
      }
      key = nextKey;
      target = value;
      characters = Array.from(value);
      count = Array.from(shown).length;
      draw();
    },
    stop() { clearTimeout(timer); },
  };
};
