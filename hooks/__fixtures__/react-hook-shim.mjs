let activeRunner = null;

function sameDeps(previous, next) {
  if (previous === undefined || next === undefined) return false;
  return previous.length === next.length && previous.every((value, index) => Object.is(value, next[index]));
}

export function useRef(initialValue) {
  const runner = activeRunner;
  const index = runner.cursor++;
  if (!runner.hooks[index]) runner.hooks[index] = { current: initialValue };
  return runner.hooks[index];
}

export function useState(initialValue) {
  const runner = activeRunner;
  const index = runner.cursor++;
  if (!runner.hooks[index]) {
    runner.hooks[index] = { value: typeof initialValue === "function" ? initialValue() : initialValue };
  }
  const setValue = (next) => {
    const value = typeof next === "function" ? next(runner.hooks[index].value) : next;
    if (Object.is(value, runner.hooks[index].value)) return;
    runner.hooks[index].value = value;
    runner.dirty = true;
  };
  return [runner.hooks[index].value, setValue];
}

export function useCallback(callback, dependencies) {
  const runner = activeRunner;
  const index = runner.cursor++;
  const previous = runner.hooks[index];
  if (!previous || !sameDeps(previous.dependencies, dependencies)) {
    runner.hooks[index] = { callback, dependencies };
  }
  return runner.hooks[index].callback;
}

export function useEffect(effect, dependencies) {
  const runner = activeRunner;
  const index = runner.cursor++;
  const previous = runner.hooks[index];
  const changed = !previous || !sameDeps(previous.dependencies, dependencies);
  runner.hooks[index] = { ...previous, dependencies, effect, changed };
  if (changed) runner.effects.push(index);
}

export function renderHook(callback) {
  const runner = {
    callback,
    hooks: [],
    cursor: 0,
    effects: [],
    dirty: false,
    result: {},
    render() {
      runner.cursor = 0;
      runner.effects = [];
      runner.dirty = false;
      activeRunner = runner;
      try {
        runner.result = callback();
      } finally {
        activeRunner = null;
      }
      for (const index of runner.effects) {
        const slot = runner.hooks[index];
        slot.cleanup?.();
        slot.cleanup = slot.effect() || undefined;
      }
    },
    flush() {
      let attempts = 0;
      do {
        runner.dirty = false;
        if (attempts === 0 || runner.dirty) runner.render();
        attempts += 1;
      } while (runner.dirty && attempts < 20);
    },
    unmount() {
      for (const slot of runner.hooks) slot?.cleanup?.();
      runner.hooks = [];
    },
  };
  runner.render();
  runner.flush();
  return runner;
}
