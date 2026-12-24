import { orpc, queryClient } from "$lib/api/orpc";
import { toastManager } from "$lib/components/ui/toast";

/** Tests a connection as it's saved and keeps what it found. For `createMutation`. */
export const testS3Connection = () =>
    orpc.s3.test.mutationOptions({
        onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.s3.key() }),
    });

/** Says how a test someone asked for went. */
export const announceS3Test = {
    onSuccess: ({ success, message }: { success: boolean; message: string }) =>
        void toastManager.add({
            type: success ? "success" : "error",
            title: success ? "The connection works" : "The test failed",
            description: message,
        }),
    onError: (error: Error) =>
        void toastManager.add({
            type: "error",
            title: "The test failed",
            description: error.message,
        }),
};
