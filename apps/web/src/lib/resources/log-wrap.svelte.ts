import { browser } from "$app/environment";

// One setting for every log view. The server renders the default; hydration corrects the few classes it sets.
export const logWrap = $state({
    current: !browser || !document.cookie.includes("log_wrap=false"),
});

export function setLogWrap(value: boolean) {
    logWrap.current = value;
    document.cookie = `log_wrap=${value}; path=/; max-age=31536000; samesite=lax`;
}
