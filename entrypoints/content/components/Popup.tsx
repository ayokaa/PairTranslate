import { GripHorizontal, Pin, X } from "lucide-solid";
import {
	createContext,
	createEffect,
	createMemo,
	createSignal,
	For,
	type JSX,
	on,
	onCleanup,
	onMount,
	Show,
	untrack,
	useContext,
} from "solid-js";
import { createStore, type SetStoreFunction, type Store } from "solid-js/store";
import { Button } from "~/components/Button";
import {
	animateDown,
	animateLift,
	createAnimatedAppearance,
	onOuterClick,
} from "~/hooks/animation";
import { t } from "~/utils/i18n";

const DEFAULT_STATE = {
	x: 12,
	y: 12,
	width: 320,
	height: 480,
	pinned: false,
	visible: true,
	zIndex: 0,
	content: () => <></>,
};
type PopupState = typeof DEFAULT_STATE & { callbacks?: PopupCallbacks };

export interface PopupCallbacks {
	onMoveEnd?: (x: number, y: number) => void;
	onResizeEnd?: (width: number, height: number) => void;
	focusTarget?: HTMLElement;
}

const activeElement = () => {
	let element = document.activeElement;
	while (element?.shadowRoot?.activeElement)
		element = element.shadowRoot.activeElement;
	return element instanceof HTMLElement ? element : undefined;
};
const restoreFocus = (element?: HTMLElement) => {
	if (!element?.isConnected) return;
	if (!element.hasAttribute("tabindex") && element.tabIndex < 0) {
		element.setAttribute("tabindex", "-1");
		const cleanup = () => element.removeAttribute("tabindex");
		element.addEventListener("blur", cleanup, { once: true });
		element.focus({ preventScroll: true });
		if (activeElement() !== element) {
			element.removeEventListener("blur", cleanup);
			cleanup();
		}
	} else element.focus({ preventScroll: true });
};

export interface PopupActions {
	togglePin: () => void;
	close: () => void;
	setPosition: (x: number, y: number) => void;
	setSize: (width: number, height: number) => void;
	setGeometry: (x: number, y: number, width: number, height: number) => void;
	isVisible: () => boolean;
}

let cnt = 0;

export interface PopupContext {
	addPopup: (
		state?: Partial<PopupState>,
		callbacks?: PopupCallbacks,
	) => PopupActions;
	popups: Store<PopupState[]>;
	setPopups: SetStoreFunction<PopupState[]>;
}
const PopupContext = createContext<PopupContext>();

export const PopupProvider = (props: { children: JSX.Element }) => {
	const [popups, setPopups] = createStore([] as PopupState[]);

	const value: PopupContext = {
		addPopup: (inputState, callbacks) => {
			const lastIdx = untrack(() => popups.length);
			const zIndex = ++cnt;
			const [state, setState] = createStore<PopupState>({
				...DEFAULT_STATE,
				...inputState,
				zIndex,
				callbacks: {
					...callbacks,
					focusTarget: callbacks?.focusTarget ?? activeElement(),
				},
			});
			setPopups(lastIdx, state);

			return {
				togglePin: () => setState("pinned", (p) => !p),
				close: () => setState("visible", false),
				setPosition: (x: number, y: number) => setState({ x, y }),
				setSize: (width: number, height: number) => setState({ width, height }),
				setGeometry: (x: number, y: number, width: number, height: number) =>
					setState({ x, y, width, height }),
				isVisible: () => state.visible,
			};
		},
		popups,
		setPopups,
	};

	return (
		<PopupContext.Provider value={value}>
			{props.children}
		</PopupContext.Provider>
	);
};

export const usePopup = () => {
	const context = useContext(PopupContext);
	if (!context) {
		throw new Error("usePopup must be used within a PopupProvider");
	}

	return context;
};

export const PopupRenderer = () => {
	const { popups, setPopups } = usePopup();

	return (
		<For each={popups}>
			{(popup, index) => (
				<PopupImpl
					onDelete={() => {
						const index_ = index();
						setPopups((p) => p.filter((_, i) => i !== index_));
					}}
					onBringToFront={() => {
						setPopups(index(), "zIndex", ++cnt);
					}}
					// @ts-ignore This should be fine on most cases
					setState={(...args) => setPopups(index(), ...args)}
					{...popup}
				/>
			)}
		</For>
	);
};

interface ImplProps extends PopupState {
	onDelete: () => void;
	onBringToFront: () => void;
	setState: SetStoreFunction<PopupState>;
}
const PopupImpl = (props: ImplProps) => {
	const [ref, setRef] = createSignal<HTMLDivElement>();
	const dismiss = () => {
		props.setState("visible", false);
		restoreFocus(props.callbacks?.focusTarget);
	};
	const shouldRender = createAnimatedAppearance(ref, () => props.visible);
	createEffect(
		on(
			shouldRender,
			(rendering) => {
				if (!rendering) {
					props.onDelete();
				}
			},
			{ defer: true },
		),
	);

	const [viewport, setViewport] = createSignal({
		width: window.innerWidth,
		height: window.innerHeight,
	});
	const positionBounds = createMemo(() => {
		const { width: innerWidth, height: innerHeight } = viewport();
		const leastX = 64;
		const leastY = 64;
		return {
			minX: leastX - props.width,
			maxX: innerWidth - leastX,
			minY: Math.max(0, leastY - props.height),
			maxY: innerHeight - leastY,
		};
	});

	onMount(() => {
		const resize = () =>
			setViewport({ width: window.innerWidth, height: window.innerHeight });
		resize();

		window.addEventListener("resize", resize, { passive: true });
		onCleanup(() => window.removeEventListener("resize", resize));
	});

	onOuterClick(
		ref,
		() => props.setState("visible", false),
		() => !props.pinned && props.visible,
	);

	type Gesture = {
		kind: "move" | "resize";
		pointerId: number;
		handle: HTMLElement;
		clientX: number;
		clientY: number;
		x: number;
		y: number;
		width: number;
		height: number;
	};
	const [activeGesture, setActiveGesture] = createSignal<Gesture>();
	const dragging = () => activeGesture()?.kind === "move";
	createEffect(() => {
		const element = ref();
		if (!element) return;
		if (activeGesture()) {
			animateLift(element);
		} else {
			animateDown(element);
		}
	});

	const startGesture = (
		kind: Gesture["kind"],
		event: PointerEvent & { currentTarget: HTMLElement },
	) => {
		if (!event.isPrimary || event.button !== 0 || activeGesture()) return;

		// Keep receiving movement and release while the pointer is over an iframe.
		event.currentTarget.setPointerCapture(event.pointerId);
		setActiveGesture({
			kind,
			pointerId: event.pointerId,
			handle: event.currentTarget,
			clientX: event.clientX,
			clientY: event.clientY,
			x: props.x,
			y: props.y,
			width: props.width,
			height: props.height,
		});
	};

	const finishGesture = (gesture: Gesture, persist: boolean) => {
		setActiveGesture(undefined);
		if (gesture.handle.hasPointerCapture(gesture.pointerId)) {
			gesture.handle.releasePointerCapture(gesture.pointerId);
		}
		if (!persist || !props.visible) return;
		if (gesture.kind === "move") {
			props.callbacks?.onMoveEnd?.(props.x, props.y);
		} else {
			props.callbacks?.onResizeEnd?.(props.width, props.height);
		}
	};

	const moveGesture = (event: PointerEvent) => {
		const gesture = activeGesture();
		if (!gesture || gesture.pointerId !== event.pointerId) return;
		if (event.pointerType === "mouse" && !(event.buttons & 1)) {
			finishGesture(gesture, true);
			return;
		}

		const dx = event.clientX - gesture.clientX;
		const dy = event.clientY - gesture.clientY;
		if (gesture.kind === "move") {
			const bounds = positionBounds();
			props.setState({
				x: Math.max(bounds.minX, Math.min(gesture.x + dx, bounds.maxX)),
				y: Math.max(bounds.minY, Math.min(gesture.y + dy, bounds.maxY)),
			});
		} else {
			props.setState({
				width: Math.max(200, gesture.width + dx),
				height: Math.max(150, gesture.height + dy),
			});
		}
	};

	const stopGesture = (event: PointerEvent) => {
		const gesture = activeGesture();
		if (gesture?.pointerId === event.pointerId) finishGesture(gesture, true);
	};

	onMount(() => {
		const onBlur = () => {
			const gesture = activeGesture();
			if (gesture) finishGesture(gesture, true);
		};
		window.addEventListener("blur", onBlur);
		onCleanup(() => {
			window.removeEventListener("blur", onBlur);
			const gesture = activeGesture();
			if (gesture) finishGesture(gesture, false);
		});
	});

	return (
		<>
			{/* Keep hit testing in this document when the gesture crosses an iframe. */}
			<Show when={props.visible && activeGesture()}>
				<div
					aria-hidden="true"
					class="fixed inset-0"
					style={{
						"z-index": props.zIndex,
						cursor: dragging() ? "grabbing" : "nwse-resize",
					}}
					onPointerMove={moveGesture}
					onPointerUp={stopGesture}
					onPointerCancel={stopGesture}
				/>
			</Show>
			<Show when={shouldRender()}>
				<div
					ref={setRef}
					class="fixed bg-base-200/90 backdrop-blur-md text-base-content rounded-box pt-0 shadow-md shadow-base-200 flex flex-col"
					onKeyDown={(event) => {
						if (event.key === "Escape") {
							event.stopPropagation();
							dismiss();
						}
					}}
					onPointerDown={props.onBringToFront}
					style={{
						left: `${props.x}px`,
						top: `${props.y}px`,
						width: `${props.width}px`,
						height: `${props.height}px`,
						"z-index": props.zIndex,
					}}
				>
					<div class="w-full h-6 bg-neutral text-neutral-content flex items-center justify-center relative rounded-tl-(--radius-box) rounded-tr-(--radius-box)">
						<div
							class="absolute inset-0 flex justify-center items-center touch-none select-none"
							classList={{
								"cursor-grabbing": dragging(),
								"cursor-grab": !dragging(),
							}}
							onPointerDown={(event) => startGesture("move", event)}
							onPointerMove={moveGesture}
							onPointerUp={stopGesture}
							onPointerCancel={stopGesture}
							onLostPointerCapture={stopGesture}
						>
							<GripHorizontal class="color-base-content" size={16} />
						</div>
						<Button
							class="z-10 rounded-none rounded-tl-(--radius-box)"
							variant={props.pinned ? "primary" : "ghost"}
							size="xs"
							aria-label={t(props.pinned ? "common.unpin" : "common.pin")}
							aria-pressed={props.pinned}
							onClick={() => props.setState("pinned", (p) => !p)}
						>
							<Pin size={16} />
						</Button>
						<div class="flex-1" />
						<Button
							class="z-10 rounded-none rounded-tr-(--radius-box)"
							variant="ghost"
							size="xs"
							aria-label={t("common.close")}
							onClick={dismiss}
						>
							<X size={16} />
						</Button>
					</div>
					<div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
						{props.content()}
					</div>
					<button
						type="button"
						aria-label={t("common.resize")}
						class="absolute bottom-0 right-0 w-4 h-4 cursor-nwse-resize touch-none select-none"
						onPointerDown={(event) => startGesture("resize", event)}
						onPointerMove={moveGesture}
						onPointerUp={stopGesture}
						onPointerCancel={stopGesture}
						onLostPointerCapture={stopGesture}
					>
						<ResizeIcon />
					</button>
				</div>
			</Show>
		</>
	);
};

const ResizeIcon = () => {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="2"
			stroke-linecap="round"
			stroke-linejoin="round"
			class="w-full h-full opacity-50"
		>
			<title>{t("common.resize")}</title>
			<line x1="20" y1="14" x2="14" y2="20" />
			<line x1="15" y1="9" x2="9" y2="15" />
		</svg>
	);
};
