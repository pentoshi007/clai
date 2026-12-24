import { getProvider } from "../../src/llm/router.js";

getProvider("free").listModels = async () => [];
