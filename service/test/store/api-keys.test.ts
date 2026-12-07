import { createMemoryApiKeyStore } from "../../src/store/api-keys.js";
import { sequentialIds } from "../../src/util/ids.js";
import { apiKeysContract } from "./api-keys-contract.js";

apiKeysContract("memory", async (clock) => createMemoryApiKeyStore(clock, sequentialIds()));
