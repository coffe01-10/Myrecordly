import { memo, useCallback, useMemo } from "react";
import { AnnotationOverlay } from "../AnnotationOverlay";
import { type TransportSnapshot, useTransportSelector } from "../state/transportStore";
import type { AnnotationRegion } from "../types";
import { isAnnotationActiveAtTime } from "./annotationVisibility";

export interface PreviewAnnotationsLayerProps {
	annotationRegions: AnnotationRegion[];
	fallbackTimelineTime: number;
	selectedAnnotationId: string | null;
	containerWidth: number;
	containerHeight: number;
	recordingRect: { x: number; y: number; width: number; height: number };
	interactionScale: number;
	onAnnotationPositionChange?: (id: string, position: { x: number; y: number }) => void;
	onAnnotationSizeChange?: (id: string, size: { width: number; height: number }) => void;
	onSelectAnnotation?: (id: string | null) => void;
}

/**
 * 独立于 VideoPlayback 的注解叶子层：
 * 仅在播放头跨入/跨出某个注解的 [startMs, endMs] 边界时触发自身重渲染，
 * 避免播放期间 60–120Hz 驱动整棵 VideoPlayback 重建。
 */
export const PreviewAnnotationsLayer = memo(function PreviewAnnotationsLayer({
	annotationRegions,
	fallbackTimelineTime,
	selectedAnnotationId,
	containerWidth,
	containerHeight,
	recordingRect,
	interactionScale,
	onAnnotationPositionChange,
	onAnnotationSizeChange,
	onSelectAnnotation,
}: PreviewAnnotationsLayerProps) {
	const computeActiveKey = useCallback(
		(timeMs: number): string => {
			if (annotationRegions.length === 0) return "";
			let key = "";
			for (let i = 0; i < annotationRegions.length; i += 1) {
				const annotation = annotationRegions[i];
				if (isAnnotationActiveAtTime(annotation, timeMs)) {
					key = key ? `${key},${annotation.id}` : annotation.id;
				}
			}
			return key;
		},
		[annotationRegions],
	);

	const fallbackKey = computeActiveKey(Math.round(fallbackTimelineTime * 1000));
	const selectActiveKey = useCallback(
		(snapshot: TransportSnapshot) => computeActiveKey(Math.round(snapshot.timelineTime * 1000)),
		[computeActiveKey],
	);
	const activeKey = useTransportSelector(selectActiveKey, fallbackKey);

	const sorted = useMemo(() => {
		if (!activeKey) return [];
		const activeIds = new Set(activeKey.split(","));
		return annotationRegions
			.filter((annotation) => activeIds.has(annotation.id))
			.sort((a, b) => a.zIndex - b.zIndex);
	}, [activeKey, annotationRegions]);

	if (sorted.length === 0) {
		return null;
	}

	const handleAnnotationClick = (clickedId: string) => {
		if (!onSelectAnnotation) return;

		if (clickedId === selectedAnnotationId && sorted.length > 1) {
			const currentIndex = sorted.findIndex((a) => a.id === clickedId);
			const nextIndex = (currentIndex + 1) % sorted.length;
			onSelectAnnotation(sorted[nextIndex].id);
		} else {
			onSelectAnnotation(clickedId);
		}
	};

	return (
		<>
			{sorted.map((annotation) => (
				<AnnotationOverlay
					key={annotation.id}
					annotation={annotation}
					isSelected={annotation.id === selectedAnnotationId}
					containerWidth={containerWidth}
					containerHeight={containerHeight}
					recordingRect={recordingRect}
					sceneTransform={{ scale: 1, x: 0, y: 0 }}
					interactionScale={interactionScale}
					onPositionChange={(id, position) => onAnnotationPositionChange?.(id, position)}
					onSizeChange={(id, size) => onAnnotationSizeChange?.(id, size)}
					onClick={handleAnnotationClick}
					zIndex={annotation.zIndex}
					isSelectedBoost={annotation.id === selectedAnnotationId}
				/>
			))}
		</>
	);
});
