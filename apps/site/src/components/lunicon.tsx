import type { SVGProps } from "react";

/** One of the web app's Lunicons for React: `file` is its Svelte component, imported with `?raw`. */
export function lunicon(file: string) {
    const [, paths = ""] = /.*\{\.\.\.props\}\s*>(.*?)<\/svg>/s.exec(file) ?? [];

    return function Lunicon(props: SVGProps<SVGSVGElement>) {
        return (
            <svg
                xmlns="http://www.w3.org/2000/svg"
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                dangerouslySetInnerHTML={{ __html: paths }}
                {...props}
            />
        );
    };
}
