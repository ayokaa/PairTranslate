import { createSignal, Show } from "solid-js";
import { render } from "solid-js/web";
import { defineUnlistedScript } from "#imports";
import { Md, MdStyled } from "~/components/MD/Markdown";
import type { MarkdownProps } from "~/components/MD/Md";

export default defineUnlistedScript(() => {
	window.__ptMarkdown = {
		mount(host, props) {
			let update: (props: MarkdownProps) => void = () => {};
			const dispose = render(() => {
				const [state, setState] = createSignal(props);
				update = (value) => setState(value);
				return (
					<Show
						when={state().styled}
						fallback={
							<Md
								text={state().text}
								tokens={state().tokens}
								onError={state().onError}
							/>
						}
					>
						<MdStyled
							text={state().text}
							tokens={state().tokens}
							onError={state().onError}
						/>
					</Show>
				);
			}, host);
			return { update, dispose };
		},
	};
});
