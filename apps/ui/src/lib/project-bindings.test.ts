import { expect, test } from "bun:test";
import { executionBindings } from "./project-bindings";

test("submit explicit clears and trim retained execution bindings", () => {
  expect(executionBindings(" ", "", "")).toEqual({
    arbiterUrl: null,
    runRoot: null,
    harness: null,
  });
  expect(executionBindings(" https://node ", "", "pi")).toEqual({
    arbiterUrl: "https://node",
    runRoot: null,
    harness: "pi",
  });
});
