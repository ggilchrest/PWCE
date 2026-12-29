// Machine-readable public pins. No store, networking or service startup.
import {gatewayProfile} from "../src/gateway/gateway-service.js";
import {tier5ProducerInputs} from "../src/gateway/compatibility-tier5.js";

if(process.argv.length!==2)throw Error("No arguments expected.");
process.stdout.write(JSON.stringify({gatewayProfile,inputs:tier5ProducerInputs()})+"\n");
