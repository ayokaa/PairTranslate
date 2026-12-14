import { type Component, type JSX, splitProps } from "solid-js";
import { tv, type VariantProps } from "tailwind-variants";
import { cn } from "~/utils/cn";

const toggleVariants = tv({
	base: "toggle",
	variants: {
		variant: {
			primary: "toggle-primary",
			secondary: "toggle-secondary",
			accent: "toggle-accent",
			info: "toggle-info",
			success: "toggle-success",
			warning: "toggle-warning",
			error: "toggle-error",
		},
		size: {
			xl: "toggle-xl",
			lg: "toggle-lg",
			md: "toggle-md",
			sm: "toggle-sm",
			xs: "toggle-xs",
		},
		error: {
			true: "toggle-error",
		},
	},
});

export interface ToggleProps
	extends Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "size">,
		VariantProps<typeof toggleVariants> {
	label?: string;
	helperText?: string;
}

export const Toggle: Component<ToggleProps> = (props) => {
	const [local, inputProps] = splitProps(props, [
		"size",
		"variant",
		"label",
		"helperText",
		"error",
		"class",
	]);

	const toggleClasses = () =>
		cn(
			toggleVariants({
				variant: local.variant,
				size: local.size,
				error: !!local.error,
			}),
			local.class,
		);

	if (local.label || local.helperText || local.error) {
		return (
			<div
				class="form-control min-w-0"
				data-setting-label={local.label}
				data-setting-invalid={local.error ? "" : undefined}
			>
				<label class="label cursor-pointer w-full min-w-0 gap-3 whitespace-normal">
					<span class="label-text min-w-0 flex-1 whitespace-normal font-medium">
						{local.label}
					</span>
					<input
						{...inputProps}
						type="checkbox"
						class={cn(toggleClasses(), "shrink-0")}
					/>
				</label>
				{(local.helperText || local.error) && (
					<div class="label text-wrap">
						<span class={cn("label-text-alt", local.error && "text-error")}>
							{local.error || local.helperText}
						</span>
					</div>
				)}
			</div>
		);
	}

	return <input {...inputProps} type="checkbox" class={toggleClasses()} />;
};
