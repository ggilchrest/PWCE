import { readFile } from "node:fs/promises";
import { validateCompatibilityLock } from "../src/gateway/compatibility-lock.js";

const [path,flag,pins,...rest] = process.argv.slice(2);
if (!path || rest.length || (flag!==undefined && (flag!=="--tier5" || !pins))) {
  console.error("Usage: node scripts/validate-pwce-compatibility-lock.mjs <lock.json> [--tier5 <expected-pins.json>]");
  process.exitCode = 2;
} else if (flag==="--tier5") {
  try {
    const {validateTier5Files}=await import("../src/gateway/compatibility-tier5.js");
    const errors=await validateTier5Files(path,pins);
    if(errors.length){
      console.error(JSON.stringify({valid:false,tier:5,errors}));
      process.exitCode=1;
    }else{
      console.log(JSON.stringify({valid:true,tier:5,qualification:"synthetic-software"}));
    }
  } catch {
    console.error(JSON.stringify({valid:false,tier:5,errors:["unreadable or invalid input"]}));
    process.exitCode=1;
  }
} else {
  try {
    const lock = JSON.parse(await readFile(path, "utf8"));
    const errors = validateCompatibilityLock(lock);
    if (errors.length) {
      console.error(JSON.stringify({ valid: false, errors }, null, 2));
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify({ valid: true, lockVersion: lock.lockVersion, environment: lock.environment }, null, 2));
    }
  } catch (error) {
    console.error(JSON.stringify({ valid: false, error: error.message }, null, 2));
    process.exitCode = 1;
  }
}
