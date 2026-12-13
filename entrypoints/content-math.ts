import katex from "katex";
import { defineUnlistedScript } from "#imports";

export default defineUnlistedScript(() => {
	window.__ptKatex = katex;
});
