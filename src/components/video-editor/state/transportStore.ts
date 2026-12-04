import { createContext, useContext, useEffect, useRef, useState } from "react";

export interface TransportSnapshot {
	/** 时间轴播放时间（秒） */
	timelineTime: number;
	/** 映射后的源视频时间（秒） */
	sourceTime: number;
	/** 是否处于播放态 */
	isPlaying: boolean;
}

export type TransportListener = (snapshot: TransportSnapshot) => void;

export interface TransportStore {
	getSnapshot(): TransportSnapshot;
	getTime(): number;
	getTimeMs(): number;
	getSourceTime(): number;
	getSourceTimeMs(): number;
	isPlaying(): boolean;
	setTime(timelineTime: number, sourceTime?: number | null): void;
	setPlaying(isPlaying: boolean): void;
	subscribe(listener: TransportListener): () => void;
}

/**
 * Headless 高频播放态 Store：
 * 播放期 60–120Hz 的时间推进只更新此 Store 并直达订阅者（DOM 直写 / 音频同步 / 边界事件），
 * 彻底绕开顶层 VideoEditor React 状态树，实现播放期 0 次全树重渲染。
 */
export function createTransportStore(initialTime = 0): TransportStore {
	let snapshot: TransportSnapshot = {
		timelineTime: Number.isFinite(initialTime) ? Math.max(0, initialTime) : 0,
		sourceTime: Number.isFinite(initialTime) ? Math.max(0, initialTime) : 0,
		isPlaying: false,
	};
	const listeners = new Set<TransportListener>();

	const notify = () => {
		for (const listener of listeners) {
			listener(snapshot);
		}
	};

	return {
		getSnapshot: () => snapshot,
		getTime: () => snapshot.timelineTime,
		getTimeMs: () => Math.round(snapshot.timelineTime * 1000),
		getSourceTime: () => snapshot.sourceTime,
		getSourceTimeMs: () => Math.round(snapshot.sourceTime * 1000),
		isPlaying: () => snapshot.isPlaying,
		setTime(timelineTime: number, sourceTime?: number | null) {
			const safeTimeline = Number.isFinite(timelineTime) ? Math.max(0, timelineTime) : 0;
			const safeSource =
				sourceTime !== undefined && sourceTime !== null && Number.isFinite(sourceTime)
					? Math.max(0, sourceTime)
					: safeTimeline;
			if (
				Math.abs(snapshot.timelineTime - safeTimeline) < 1e-7 &&
				Math.abs(snapshot.sourceTime - safeSource) < 1e-7
			) {
				return;
			}
			snapshot = {
				timelineTime: safeTimeline,
				sourceTime: safeSource,
				isPlaying: snapshot.isPlaying,
			};
			notify();
		},
		setPlaying(isPlaying: boolean) {
			if (snapshot.isPlaying === isPlaying) {
				return;
			}
			snapshot = {
				timelineTime: snapshot.timelineTime,
				sourceTime: snapshot.sourceTime,
				isPlaying,
			};
			notify();
		},
		subscribe(listener: TransportListener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

export const TransportStoreContext = createContext<TransportStore | null>(null);

export function useTransportStore(): TransportStore | null {
	return useContext(TransportStoreContext);
}

/**
 * 细粒度边界订阅 Hook：仅当 selector(snapshot) 结果真正变化时才触发当前叶子组件重渲染。
 * 例如用于字幕 cue/word 切换或注解进入/离开可视区间的事件边界。
 */
export function useTransportSelector<T>(
	selector: (snapshot: TransportSnapshot) => T,
	fallbackValue: T,
	isEqual: (left: T, right: T) => boolean = Object.is,
): T {
	const store = useTransportStore();
	const selectorRef = useRef(selector);
	selectorRef.current = selector;
	const isEqualRef = useRef(isEqual);
	isEqualRef.current = isEqual;

	const [value, setValue] = useState<T>(() =>
		store ? selector(store.getSnapshot()) : fallbackValue,
	);
	const valueRef = useRef(value);
	valueRef.current = value;

	useEffect(() => {
		if (!store) {
			return;
		}
		const checkAndUpdate = (nextSnapshot: TransportSnapshot) => {
			const nextValue = selectorRef.current(nextSnapshot);
			if (!isEqualRef.current(valueRef.current, nextValue)) {
				valueRef.current = nextValue;
				setValue(nextValue);
			}
		};
		checkAndUpdate(store.getSnapshot());
		return store.subscribe(checkAndUpdate);
	}, [store]);

	useEffect(() => {
		if (!store) {
			return;
		}
		const nextValue = selector(store.getSnapshot());
		if (!isEqualRef.current(valueRef.current, nextValue)) {
			valueRef.current = nextValue;
			setValue(nextValue);
		}
	}, [store, selector]);

	return store ? value : fallbackValue;
}
