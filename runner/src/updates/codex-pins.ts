// Approved-main trust anchors, independently copied from OpenAI's GitHub
// release asset digests, never from npm metadata. New versions require a
// reviewed repository update. Sources: https://github.com/openai/codex/releases
export const CODEX_PINS: Record<string, Record<string, string>> = {
  "0.172.0": {
    "launcher": "40777b4155e19f2625bc39a74a94d7d24f84efe006dbdcc4a83fab25de8d7e79",
    "darwin-arm64": "49db4f169ecb69222b4bc20748e3b71eb8d8310dc497560b4ee3262cb076de51",
    "darwin-x64": "ae1938be915f6a12aedad126a622d97448065d0e9a57c94f1ef81823495b23d3",
    "linux-arm64": "426f39a5b6200ae6706a137a141912c8ebbdbdfc62021999d681c1fd39928a2a",
    "linux-x64": "48a5ee5dba98c7745a48b8d72af84f91880fec5856269627328fd564f60d41a7",
    "win32-arm64": "368b0abcff4e05016f4529872ca3de6999fd1452e20e3a7b13f69934b7cae0bd",
    "win32-x64": "4e45a12e8711a35ba9de65b45c49dc400e67a8bd0e2c18a7793673bddbe67b0d"
  },
  "0.164.0": {
    "launcher": "afb117ec0d382744583dd13154ba0ca6b0f1980f8ed6a23bffb3aaadb6226e30",
    "darwin-arm64": "9b5a35be1975ceb332eaf274032f375b017ab644ff0165737ead03277fae77cd",
    "darwin-x64": "77b69304fe4be92cf52aeb6f0493bf60ed01147e215184d79d74a8b996293c29",
    "linux-arm64": "048a62731ce28aa000508efcc032302e58488ca079970dcae06d28df39ae5ce0",
    "linux-x64": "62659fefd9a8efa21a496402fde3c11c025bbeee735a582968f8ffd14cb5f79c",
    "win32-arm64": "5b8f542ad5396f306a73b765ff157f9bbc229cdde488930efeca2859eeec9a6d",
    "win32-x64": "4fbd23473a2fc223396cdd8490d3f658d368438134c12a3f1dac9d1e2041a65b"
  }
};
