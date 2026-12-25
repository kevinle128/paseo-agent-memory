import React from "react";

const internals = (
  React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: object | null };
  }
).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

interface Fiber {
  hooks: unknown[];
  cursor: number;
  childCursor: number;
  children: Fiber[];
}

export interface PressHit {
  label?: string;
  testID?: string;
  disabled?: boolean;
  selected?: boolean;
  onPress?: () => void;
  /** The texts drawn inside the control, in draw order. */
  text: string[];
}

export interface SelectHit {
  label?: string;
  value?: string;
  disabled?: boolean;
  options: { label: string; value: string }[];
  onValueChange?: (value: string) => void;
}

export interface InputHit {
  placeholder?: string;
  value?: string;
  editable?: boolean;
  onChangeText: (value: string) => void;
}

export interface Surface {
  texts: string[];
  inputs: InputHit[];
  press: PressHit[];
  selects: SelectHit[];
  /** Every `style` prop the last draw met, arrays flattened, so a test can assert on layout. */
  styles: Record<string, unknown>[];
  rerender: (node?: unknown) => void;
  unmount: () => void;
}

function createFiber(): Fiber {
  return { hooks: [], cursor: 0, childCursor: 0, children: [] };
}

function sameDeps(left: readonly unknown[] | undefined, right: readonly unknown[] | undefined): boolean {
  if (!left || !right || left.length !== right.length) return false;
  return left.every((item, index) => Object.is(item, right[index]));
}

/** One-pass render that keeps hook state for `rerender`. Restores React's dispatcher when it returns. */
export function renderSurface(node: unknown): Surface {
  const root = createFiber();
  const texts: string[] = [];
  const press: PressHit[] = [];
  const selects: SelectHit[] = [];
  const inputs: InputHit[] = [];
  const styles: Record<string, unknown>[] = [];
  let current = node;
  let active: Fiber | null = null;
  const pendingEffects: Array<{ frame: Fiber; index: number; deps?: readonly unknown[]; fn: () => void | (() => void) }> = [];

  const runCleanups = (fiber: Fiber): void => {
    for (const hook of fiber.hooks) {
      if (hook && typeof hook === "object" && "cleanup" in hook && typeof (hook as { cleanup?: unknown }).cleanup === "function") {
        (hook as { cleanup: () => void }).cleanup();
      }
    }
    for (const child of fiber.children) runCleanups(child);
  };

  const dispatcher = {
    useState(initial: unknown) {
      if (!active) throw new Error("hook outside component");
      const frame = active;
      const index = frame.cursor++;
      if (frame.hooks.length <= index) {
        frame.hooks.push(typeof initial === "function" ? (initial as () => unknown)() : initial);
      }
      const set = (value: unknown) => {
        frame.hooks[index] = typeof value === "function" ? (value as (prev: unknown) => unknown)(frame.hooks[index]) : value;
      };
      return [frame.hooks[index], set] as const;
    },
    useMemo(fn: () => unknown, deps?: readonly unknown[]) {
      if (!active) throw new Error("hook outside component");
      const frame = active;
      const index = frame.cursor++;
      const previous = frame.hooks[index] as { deps?: readonly unknown[]; value: unknown } | undefined;
      if (!previous || deps === undefined || !sameDeps(previous.deps, deps)) {
        const value = fn();
        frame.hooks[index] = { deps, value };
        return value;
      }
      return previous.value;
    },
    useCallback(fn: unknown, deps?: readonly unknown[]) {
      if (!active) throw new Error("hook outside component");
      const frame = active;
      const index = frame.cursor++;
      const previous = frame.hooks[index] as { deps?: readonly unknown[]; value: unknown } | undefined;
      if (!previous || deps === undefined || !sameDeps(previous.deps, deps)) {
        frame.hooks[index] = { deps, value: fn };
        return fn;
      }
      return previous.value;
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      if (!active) throw new Error("hook outside component");
      const frame = active;
      const index = frame.cursor++;
      // The effect runs after the draw. Its slot is held now, so a hook that comes later in the same
      // first render gets its own index and not this one.
      if (frame.hooks.length <= index) frame.hooks.push(undefined);
      const previous = frame.hooks[index] as { deps?: readonly unknown[]; cleanup?: () => void } | undefined;
      if (!previous || deps === undefined || !sameDeps(previous.deps, deps)) {
        pendingEffects.push({ frame, index, deps, fn });
      }
    },
    useLayoutEffect() {},
    useInsertionEffect() {},
    useRef(value: unknown) {
      if (!active) throw new Error("hook outside component");
      const frame = active;
      const index = frame.cursor++;
      if (frame.hooks.length <= index) frame.hooks.push({ current: value });
      return frame.hooks[index];
    },
    useId() {
      return ":r1:";
    },
    useContext() {
      return null;
    },
    useTransition() {
      return [false, () => undefined] as const;
    },
    useSyncExternalStore(_subscribe: unknown, get: () => unknown) {
      return get();
    },
    useImperativeHandle() {},
    useOptimistic(value: unknown) {
      return [value, () => undefined] as const;
    },
    useDeferredValue(value: unknown) {
      return value;
    },
    useDebugValue() {},
  };

  const walk = (next: unknown, parent: Fiber): void => {
    if (next == null || typeof next === "boolean") return;
    if (typeof next === "string" || typeof next === "number") {
      texts.push(String(next));
      return;
    }
    if (Array.isArray(next)) {
      for (const child of next) walk(child, parent);
      return;
    }
    if (typeof next !== "object" || !("type" in next) || !("props" in next)) return;
    const element = next as { type: unknown; props?: Record<string, unknown> | null };
    const props = element.props ?? {};
    if (typeof element.type === "function") {
      let fiber = parent.children[parent.childCursor];
      if (!fiber) {
        fiber = createFiber();
        parent.children[parent.childCursor] = fiber;
      }
      parent.childCursor += 1;
      fiber.cursor = 0;
      fiber.childCursor = 0;
      const previous = active;
      active = fiber;
      let rendered: unknown;
      try {
        rendered = (element.type as (input: unknown) => unknown)(props);
      } finally {
        active = previous;
      }
      walk(rendered, fiber);
      fiber.children.length = fiber.childCursor;
      return;
    }
    for (const style of [props.style].flat(Infinity)) {
      if (style && typeof style === "object") styles.push(style as Record<string, unknown>);
    }
    if (typeof props.accessibilityLabel === "string") texts.push(props.accessibilityLabel);
    if (typeof props.label === "string") texts.push(props.label);
    if (typeof props.title === "string") texts.push(props.title);
    if (typeof props.placeholder === "string") texts.push(props.placeholder);
    if (Array.isArray(props.options)) {
      for (const option of props.options) {
        if (option && typeof option === "object" && "label" in option && typeof option.label === "string") texts.push(option.label);
      }
    }
    let hit: PressHit | null = null;
    if (typeof props.onPress === "function") {
      hit = {
        label: typeof props.accessibilityLabel === "string" ? props.accessibilityLabel : typeof props.label === "string" ? props.label : undefined,
        testID: typeof props.testID === "string" ? props.testID : undefined,
        disabled: typeof props.disabled === "boolean" ? props.disabled : undefined,
        selected: (props.accessibilityState as { selected?: boolean } | undefined)?.selected,
        onPress: props.onPress as () => void,
        text: [],
      };
      press.push(hit);
    }
    if (typeof props.onChangeText === "function") {
      inputs.push({
        placeholder: typeof props.placeholder === "string" ? props.placeholder : undefined,
        value: typeof props.value === "string" ? props.value : undefined,
        editable: typeof props.editable === "boolean" ? props.editable : undefined,
        onChangeText: props.onChangeText as (value: string) => void,
      });
    }
    if (typeof props.onValueChange === "function") {
      selects.push({
        label: typeof props.label === "string" ? props.label : undefined,
        value: typeof props.value === "string" ? props.value : undefined,
        disabled: typeof props.disabled === "boolean" ? props.disabled : undefined,
        options: Array.isArray(props.options) ? (props.options as { label: string; value: string }[]) : [],
        onValueChange: props.onValueChange as (value: string) => void,
      });
    }
    const from = texts.length;
    walk(props.children, parent);
    if (hit) hit.text = texts.slice(from);
  };

  const draw = () => {
    texts.length = 0;
    press.length = 0;
    selects.length = 0;
    inputs.length = 0;
    styles.length = 0;
    root.childCursor = 0;
    root.cursor = 0;
    const previous = internals.H;
    internals.H = new Proxy(dispatcher, {
      get(target, prop) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop);
        return () => undefined;
      },
    });
    try {
      pendingEffects.length = 0;
      walk(current, root);
      root.children.length = root.childCursor;
    } finally {
      internals.H = previous;
    }
    for (const effect of pendingEffects) {
      const prev = effect.frame.hooks[effect.index] as { cleanup?: () => void } | undefined;
      prev?.cleanup?.();
      const cleanup = effect.fn();
      effect.frame.hooks[effect.index] = {
        deps: effect.deps,
        cleanup: typeof cleanup === "function" ? cleanup : undefined,
      };
    }
    pendingEffects.length = 0;
  };

  draw();
  return {
    texts,
    press,
    selects,
    inputs,
    styles,
    rerender(next?: unknown) {
      if (arguments.length > 0) current = next;
      draw();
    },
    unmount() {
      runCleanups(root);
    },
  };
}
