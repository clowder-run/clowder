import { expect, test } from "vite-plus/test";
import {
    settingsTabs,
    tabOfSection,
} from "../../apps/web/src/lib/components/settings/settings-tabs";

const ids = (organization?: { role: string }) => settingsTabs(organization).map(({ id }) => id);

test("shows only the tabs a person can use", () => {
    expect(ids({ role: "owner" })).toEqual(["organization", "account", "audit-log"]);
    expect(ids({ role: "member" })).toEqual(["organization", "account"]);
    expect(ids()).toEqual(["account"]);
});

test("old section links open the tab that has the section now", () => {
    expect(["profile", "preferences", "security"].map(tabOfSection)).toEqual(
        Array(3).fill("account"),
    );
    expect(["organization", "members", "api-keys", "danger"].map(tabOfSection)).toEqual(
        Array(4).fill("organization"),
    );
    expect(tabOfSection("audit-log")).toBe("audit-log");
});
