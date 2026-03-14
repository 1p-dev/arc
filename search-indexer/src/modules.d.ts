declare module "json5" {
  const JSON5: {
    parse: (text: string) => unknown;
    stringify: (value: unknown) => string;
  };
  export default JSON5;
}

declare module "yaml" {
  const YAML: {
    parse: (text: string) => unknown;
  };
  export default YAML;
}
