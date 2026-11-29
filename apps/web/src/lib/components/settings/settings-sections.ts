import SlidersHorizontal from "phosphor-svelte/lib/SlidersHorizontalIcon";
import KeyRound from "phosphor-svelte/lib/KeyIcon";
import Lock from "phosphor-svelte/lib/LockIcon";
import Settings from "phosphor-svelte/lib/GearSixIcon";
import TriangleAlert from "phosphor-svelte/lib/WarningIcon";
import User from "phosphor-svelte/lib/UserIcon";
import Users from "phosphor-svelte/lib/UsersIcon";
import Cube from "phosphor-svelte/lib/CubeIcon";
import BellRinging from "phosphor-svelte/lib/BellRingingIcon";
import IdentificationCard from "phosphor-svelte/lib/IdentificationCardIcon";
import { parseAsStringLiteral } from "nuqs-svelte";
import type { Component } from "svelte";

export const sections = [
    "profile",
    "preferences",
    "security",
    "organization",
    "members",
    "sandbox-images",
    "notifications",
    "single-sign-on",
    "api-keys",
    "danger",
] as const;

export type SettingsSectionId = (typeof sections)[number];

export type SettingsNavGroup = {
    label: string;
    items: { value: SettingsSectionId; label: string; icon: Component }[];
};

export const sectionParser = parseAsStringLiteral(sections);

export function isOwner(role: string) {
    return role.split(",").some((item) => item.trim() === "owner");
}

export function settingsGroups(
    organization: { name: string; role: string } | undefined,
    instanceAdmin: boolean,
): SettingsNavGroup[] {
    const account: SettingsNavGroup = {
        label: "Account",
        items: [
            { value: "profile", label: "Profile", icon: User },
            { value: "preferences", label: "Preferences", icon: SlidersHorizontal },
            { value: "security", label: "Security", icon: Lock },
        ],
    };

    if (!organization) return [account];

    const ownerItems: SettingsNavGroup["items"] = isOwner(organization.role)
        ? [
              { value: "api-keys", label: "API keys", icon: KeyRound },
              { value: "danger", label: "Danger zone", icon: TriangleAlert },
          ]
        : [];

    return [
        account,
        {
            label: organization.name,
            items: [
                { value: "organization", label: "General", icon: Settings },
                { value: "members", label: "Members", icon: Users },
                { value: "sandbox-images", label: "Sandbox images", icon: Cube },
                { value: "notifications", label: "Notifications", icon: BellRinging },
                // Only instance admins configure single sign-on; see the oidc router.
                ...(instanceAdmin
                    ? [
                          {
                              value: "single-sign-on" as const,
                              label: "Single sign-on",
                              icon: IdentificationCard,
                          },
                      ]
                    : []),
                ...ownerItems,
            ],
        },
    ];
}

// Falls back to Profile when the section is unknown or hidden from this
// user, e.g. a non-owner opening ?section=api-keys.
export function activeSection(groups: SettingsNavGroup[], value: string | null) {
    return (
        groups.flatMap((group) => group.items).find((item) => item.value === value)?.value ??
        "profile"
    );
}
