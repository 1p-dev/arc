import { curatedBedrockRegions } from "player-one/plugin-sdk/curated-models";
import type { ModelDefinitionConfig, ModelsJsonProviderConfig } from "player-one/plugin-sdk/provider-models";
import {
  AWS_SDK_CREDENTIALS_MARKER,
  bedrockRuntimeBaseUrl,
  curatedModelDefinitionsForProvider,
  isAwsCommercialRegion,
} from "player-one/plugin-sdk/provider-models";

const PROVIDER_ID = "amazon-bedrock";

/**
 * The catalogue's Bedrock rows served in `region` at their stated price. A row
 * that names its regions (`params.bedrockRegions`: the In-Region rows, and a
 * Global row whose price depends on the source region) is left out elsewhere,
 * since it would be refused there or cost what the row does not say. Outside
 * AWS's commercial partition (GovCloud, China) no row holds: the Global
 * profiles are not served there and the prices are the commercial ones.
 */
export function amazonBedrockModelsForRegion(region: string): ModelDefinitionConfig[] {
  if (!isAwsCommercialRegion(region)) {
    return [];
  }
  return curatedModelDefinitionsForProvider(PROVIDER_ID).filter((model) => {
    const regions = curatedBedrockRegions(PROVIDER_ID, model.id);
    return !regions || regions.includes(region);
  });
}

/**
 * Amazon Bedrock as an implicit models.json provider, in one region. The
 * models are the catalogue's amazon-bedrock rows
 * (catalog/models/amazon-bedrock.jsonc), read when the provider is built,
 * never at import, so a refreshed catalogue reaches the next build. A
 * connection's stored endpoint replaces `baseUrl` through the providers
 * overlay; the region pin at dispatch follows whichever endpoint wins.
 *
 * `apiKey` is a non-secret marker: pi's ModelRegistry needs one on a
 * provider that defines models, and the real credential (the connection's
 * Bedrock API key, or the host's AWS SDK chain) is resolved per call.
 */
export function buildAmazonBedrockProvider(params: { region: string }): ModelsJsonProviderConfig {
  return {
    baseUrl: bedrockRuntimeBaseUrl(params.region),
    api: "bedrock-converse-stream",
    apiKey: AWS_SDK_CREDENTIALS_MARKER, // secret-scan-ok: non-secret marker
    models: amazonBedrockModelsForRegion(params.region),
  };
}
