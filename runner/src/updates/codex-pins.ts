// Approved-main trust anchors, independently copied from OpenAI's GitHub
// release asset digests, never from npm metadata. New stable versions use
// signed npm provenance (codex-provenance.ts). These pins also work offline. Sources: https://github.com/openai/codex/releases
export const CODEX_PINS: Record<string, Record<string, string>> = {
  "0.177.4": {
    "launcher": "875d72c9480526b60ddbce70c969fef8c6c81dbc890b9d23483bdb8ca96ffa41",
    "darwin-arm64": "38ebfe0d774a57c9daa20db059291349f08ed8ef703497140551bd125da59131",
    "darwin-x64": "611796f783b8c66ed467ad425b8afc4829b2fdd41be8f9e08d2f5ba1ca7c707a",
    "linux-arm64": "bdc7e9f5645badfaac5af26f147e7c885bab95e98662c4d4d49fccffb0f90b1c",
    "linux-x64": "59e1a39c26fefa79dc757aaaa0bdcb5416d68b0cb27f0f810b63f653c3709182",
    "win32-arm64": "fcfff83753a886b7b067bff3ef9d7ce7d93e48060bf411c9266d1731eb5b9aa6",
    "win32-x64": "1974a4c0f4d21b92f01a957c4f98b638abf82c98232c66830743048e4dcbffb1"
  },
  "0.177.3": {
    "launcher": "3bcbeb5c8384cd6bce9f1c1e77bab745622eea9aa089940e05cb371f3092618c",
    "darwin-arm64": "36c1be20358cb69de2152265ebede052e9fc5cc0160f26a739d429e87cebe357",
    "darwin-x64": "6b2129bbbca3acd3cc297a2d882c6a011cc4b10666331afa5bff750108d5c8ef",
    "linux-arm64": "b0e25a0111b6302ede307ce9736daa7623c88cfe174dab345d0a94f6840a91dd",
    "linux-x64": "1f073be2c74e5e2377e7e0590ba428b1638f38e22939bc1796f8d9040187c008",
    "win32-arm64": "ba9d34945cb789b52f072f93cdfb8bdd0a6e7c505be16ac262eab658e59dd407",
    "win32-x64": "f519573db75b9a5174d8e28339e7a5d523c663ab5d66b1fdaee822092324dcc3"
  },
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
