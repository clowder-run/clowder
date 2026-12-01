import * as v from "valibot";

// Narrowing for parsed YAML and JSON values, matching effect's `Predicate` without depending on effect.

const string = v.string();

const number = v.number();

const boolean = v.boolean();

const object = v.looseObject({});

export const isString = (value: unknown): value is string => v.is(string, value);

export const isNumber = (value: unknown): value is number => v.is(number, value);

export const isBoolean = (value: unknown): value is boolean => v.is(boolean, value);

/** A non-null, non-array object; valibot's object schemas alone also accept arrays. */
export const isObject = (value: unknown): value is v.InferOutput<typeof object> =>
    v.is(object, value) && !Array.isArray(value);
