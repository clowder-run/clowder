import CircleAlertIcon from "$lib/lunicons/AlertCircleIcon.svelte";
import CircleCheckIcon from "$lib/lunicons/CheckCircleIcon.svelte";
import InfoIcon from "$lib/lunicons/InfoIcon.svelte";
import LoaderCircleIcon from "$lib/lunicons/Loader2Icon.svelte";
import TriangleAlertIcon from "$lib/lunicons/AlertTriangleIcon.svelte";

export const TOAST_ICONS = {
    error: CircleAlertIcon,
    info: InfoIcon,
    loading: LoaderCircleIcon,
    success: CircleCheckIcon,
    warning: TriangleAlertIcon,
} as const;

export function upsertReplayClassName(toast: {
    type?: string;
    updateKey?: number;
}): string | undefined {
    const k = toast.updateKey ?? 0;

    if (k <= 0) return undefined;
    const isEven = k % 2 === 0;

    if (toast.type === "error") {
        return isEven ? "animate-toast-error-even" : "animate-toast-error-odd";
    }

    return isEven ? "animate-toast-success-even" : "animate-toast-success-odd";
}
