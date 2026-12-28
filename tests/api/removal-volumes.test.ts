import { expect, it } from "vite-plus/test";

import { composeVolumes } from "../../packages/api/src/resources/removal";

const pinned = [["data", { name: "shop-data" }]];

it.each([
    ["its own", "volumes:\n  data:\n    name: shop-data\n"],
    ["merged ones", "x-base: &base\n  volumes:\n    data:\n      name: shop-data\n<<: *base\n"],
    [
        "merged ones in YAML 1.1",
        "%YAML 1.1\n---\nx-base: &base\n  volumes:\n    data:\n      name: shop-data\n<<: *base\n",
    ],
    [
        "merged ones next to an undefined alias",
        "x-base: &base\n  volumes:\n    data:\n      name: shop-data\n<<: *base\nservices:\n  web:\n    <<: *missing\n    environment: *shared\n",
    ],
])("finds the volumes a Compose file names: %s", (_, spec) => {
    expect(composeVolumes(spec)).toEqual(pinned);
});

it.each(["services: [", "volumes: *missing\n", "- a\n", "<<: text\n"])(
    "finds none in %j, without throwing",
    (spec) => {
        expect(composeVolumes(spec)).toEqual([]);
    },
);
