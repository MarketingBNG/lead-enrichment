import { createMemoryCrmPushStore } from "../../src/store/memory/crm-push.js";
import { crmPushContract } from "./crm-push-contract.js";

crmPushContract("memory", async () => createMemoryCrmPushStore());
