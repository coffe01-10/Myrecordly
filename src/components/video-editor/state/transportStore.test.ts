import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createTransportStore,
	type TransportSnapshot,
	type TransportStore,
	useTransportSelector,
} from "./transportStore";

const reactHarness = vi.hoisted(() => ({
	contextValue: null as TransportStore | null,
	stateValue: undefined as unknown,
	hasState: false,
	setStateCalls: 0,
	refs: [] as { current: unknown }[],
	refIndex: 0,
	effects: [] as Array<{ fn: () => void | (() => void); deps: unknown[] }>,
	cleanups: [] as Array<(() => void) | undefined>,
}));

vi.mock("react", () => ({
	createContext: () => ({ Provider: null }),
	useContext: () => reactHarness.contextValue,
	useRef: <T>(initial: T) => {
		const index = reactHarness.refIndex++;
		reactHarness.refs[index] ??= { current: initial };
		return reactHarness.refs[index] as { current: T };
	},
	useState: <T>(initial: T | (() => T)) => {
		if (!reactHarness.hasState) {
			reactHarness.stateValue = typeof initial === "function" ? (initial as () => T)() : initial;
			reactHarness.hasState = true;
		}
		const setState = (next: T | ((prev: T) => T)) => {
			reactHarness.setStateCalls += 1;
			reactHarness.stateValue =
				typeof next === "function"
					? (next as (prev: T) => T)(reactHarness.stateValue as T)
					: next;
		};
		return [reactHarness.stateValue as T, setState] as const;
	},
	useEffect: (fn: () => void | (() => void), deps: unknown[] = []) => {
		reactHarness.effects.push({ fn, deps });
	},
}));

function resetHarness() {
	for (const cleanup of reactHarness.cleanups) {
		cleanup?.();
	}
	reactHarness.contextValue = null;
	reactHarness.stateValue = undefined;
	reactHarness.hasState = false;
	reactHarness.setStateCalls = 0;
	reactHarness.refs = [];
	reactHarness.refIndex = 0;
	reactHarness.effects = [];
	reactHarness.cleanups = [];
}

function renderSelector<T>(
	selector: (snapshot: TransportSnapshot) => T,
	fallback: T,
	previousDeps?: unknown[][],
): { value: T; deps: unknown[][] } {
	reactHarness.refIndex = 0;
	reactHarness.effects = [];
	const value = useTransportSelector(selector, fallback);
	const nextDeps = reactHarness.effects.map((effect) => effect.deps);
	reactHarness.effects.forEach((effect, index) => {
		const prev = previousDeps?.[index];
		const changed =
			!prev ||
			prev.length !== effect.deps.length ||
			effect.deps.some((dep, depIndex) => !Object.is(dep, prev[depIndex]));
		if (changed) {
			reactHarness.cleanups[index]?.();
			const cleanup = effect.fn();
			reactHarness.cleanups[index] = typeof cleanup === "function" ? cleanup : undefined;
		}
	});
	return { value, deps: nextDeps };
}

afterEach(() => {
	resetHarness();
});

describe("createTransportStore", () => {
	it("安全钳制初始值与非有限时间戳，并精准换算毫秒", () => {
		const negativeStore = createTransportStore(-5);
		expect(negativeStore.getTime()).toBe(0);
		expect(negativeStore.getSourceTime()).toBe(0);
		expect(negativeStore.isPlaying()).toBe(false);

		const store = createTransportStore(1.2346);
		expect(store.getTimeMs()).toBe(1235);
		expect(store.getSourceTimeMs()).toBe(1235);

		store.setTime(Number.NaN, Number.POSITIVE_INFINITY);
		expect(store.getTime()).toBe(0);
		expect(store.getSourceTime()).toBe(0);
	});

	it("支持 timelineTime 与 sourceTime 独立维护，并对重复值去重", () => {
		const store = createTransportStore(0);
		const listener = vi.fn();
		const unsubscribe = store.subscribe(listener);

		store.setTime(2.5, 10.25);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(store.getTimeMs()).toBe(2500);
		expect(store.getSourceTimeMs()).toBe(10250);

		// 相同值不触发通知
		store.setTime(2.5, 10.25);
		expect(listener).toHaveBeenCalledTimes(1);

		// 仅 sourceTime 变化（例如剪辑裁剪后同一时间轴位置映射到新源位置）必须通知
		store.setTime(2.5, 14.0);
		expect(listener).toHaveBeenCalledTimes(2);
		expect(store.getSourceTimeMs()).toBe(14000);

		// setPlaying 去重
		store.setPlaying(true);
		store.setPlaying(true);
		expect(listener).toHaveBeenCalledTimes(3);
		expect(store.isPlaying()).toBe(true);

		unsubscribe();
		store.setTime(3.0, 15.0);
		expect(listener).toHaveBeenCalledTimes(3);
	});
});

describe("useTransportSelector 零重渲染边界订阅", () => {
	it("120Hz 播放推进 120 帧期间，无边界变化时 0 次触发 React setState，仅在区间边界触发精确更新", () => {
		const store = createTransportStore(0);
		store.setPlaying(true);
		reactHarness.contextValue = store;

		// 模拟注解区间 [200ms, 600ms]
		const selectActiveAnnotationKey = (snapshot: TransportSnapshot) => {
			const ms = Math.round(snapshot.timelineTime * 1000);
			return ms >= 200 && ms <= 600 ? "ann-1" : "";
		};

		const rendered = renderSelector(selectActiveAnnotationKey, "");
		expect(rendered.value).toBe("");
		expect(reactHarness.setStateCalls).toBe(0);

		// 以 120Hz 推进 120 帧（0ms -> 1000ms）
		for (let frame = 1; frame <= 120; frame += 1) {
			const sec = frame / 120;
			store.setTime(sec, sec);
		}

		// 120 帧里仅在进入 200ms（"" -> "ann-1"）与离开 600ms（"ann-1" -> ""）时各更新 1 次
		expect(reactHarness.setStateCalls).toBe(2);
		expect(reactHarness.stateValue).toBe("");
	});

	it("selector 依赖变化时无需重新订阅即可同步最新快照结果", () => {
		const store = createTransportStore(0.5);
		reactHarness.contextValue = store;
		const subscribeSpy = vi.spyOn(store, "subscribe");

		const firstSelector = () => "disabled";
		const first = renderSelector(firstSelector, "fallback");
		expect(first.value).toBe("disabled");
		expect(subscribeSpy).toHaveBeenCalledTimes(1);

		// 模拟字幕开关打开：selector 引用变化，应在不重复 subscribe 的前提下立即计算新值
		const secondSelector = (snapshot: TransportSnapshot) =>
			`cue@${Math.round(snapshot.sourceTime * 1000)}`;
		renderSelector(secondSelector, "fallback", first.deps);
		expect(subscribeSpy).toHaveBeenCalledTimes(1);
		expect(reactHarness.stateValue).toBe("cue@500");
		expect(reactHarness.setStateCalls).toBe(1);
	});

	it("在无 TransportStoreContext 时透明降级到 fallbackValue", () => {
		reactHarness.contextValue = null;
		const { value } = renderSelector((snapshot) => snapshot.timelineTime, 42);
		expect(value).toBe(42);
		expect(reactHarness.setStateCalls).toBe(0);
	});
});
