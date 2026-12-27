import type { SVGProps } from "react";

// Same bucket as apps/web/src/lib/lunicons/BucketIcon.svelte.
export function BucketIcon(props: SVGProps<SVGSVGElement>) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="1em"
            height="1em"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            {...props}
        >
            <path d="M5 10.5C5 8.85 7.6 8 12 8S19 8.85 19 10.5 16.4 13 12 13 5 12.15 5 10.5Z" />
            <path d="M5 10.5C5 11.3 5.16 12.1 5.34 13L6.42 18.4C6.74 20 9.1 21 12 21S17.26 20 17.58 18.4L18.66 13C18.84 12.1 19 11.3 19 10.5" />
            <path d="M5.45 12.6C4.65 12.3 4 11.7 4 10.3C4 5.2 7.1 3 12 3S20 5.2 20 10.3C20 11.7 19.35 12.3 18.55 12.6" />
        </svg>
    );
}
