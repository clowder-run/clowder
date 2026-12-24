import { orpc, queryClient } from "$lib/api/orpc";
import { toastManager } from "$lib/components/ui/toast";

/** Signs in and lists what a connection reaches, then says how that went. For `createMutation`. */
export const testGitConnection = () =>
    orpc.connections.testConnection.mutationOptions({
        onSuccess: ({ account, repositoryCount, truncated }) =>
            toastManager.add({
                type: "success",
                title: account ? `Signed in as ${account.login}` : "The server can be read",
                description: `${truncated ? "More than " : ""}${repositoryCount} ${
                    repositoryCount === 1 ? "repository" : "repositories"
                } within reach.`,
            }),
        onError: (error) =>
            toastManager.add({
                type: "error",
                title: "The connection doesn't work",
                description: error.message,
            }),
        onSettled: () =>
            Promise.all([
                queryClient.invalidateQueries({ queryKey: orpc.connections.check.key() }),
                queryClient.invalidateQueries({ queryKey: orpc.connections.getRepositories.key() }),
            ]),
    });
