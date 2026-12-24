import { orpc, queryClient } from "$lib/api/orpc";
import { toastManager } from "$lib/components/ui/toast";

/** Sends a test message and says how that went. For `createMutation`. */
export const testChannel = () =>
    orpc.notifications.test.mutationOptions({
        onSuccess: () =>
            void toastManager.add({
                type: "success",
                title: "Test notification sent",
            }),
        onError: (error) =>
            void toastManager.add({
                type: "error",
                title: "Test notification failed",
                description: error.message,
            }),
        // The channel remembers whether it arrived.
        onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.notifications.list.key() }),
    });
