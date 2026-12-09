export {
  BEHAVIOUR_HOOKS,
  BEHAVIOUR_SCRIPT_EXTENSIONS,
  EXPRESSION_EXTENSIONS,
  AVATAR_VIDEO_EXTENSIONS,
  isAvatarFile,
  CHARACTER_ID_PATTERN,
  IGNORED_CAPABILITIES_KEY,
  PACK_ID_PATTERN,
  SEMVER_PATTERN,
  characterDefinitionSchema,
  issuesOf,
  packManifestSchema,
  relativePathSchema,
  validateCharacter,
  validateManifest,
} from './schema.js';
export type { ValidationIssue } from './schema.js';

export {
  isInside,
  isSafeRelativePath,
  joinRelative,
  normalizeRelativePath,
  resolveAssetPath,
} from './paths.js';
export type { NormalizedPath } from './paths.js';

export {
  ASSET_KIND_BY_EXTENSION,
  DEFAULT_MEDIA_ROOT,
  DEFAULT_MIME,
  KIND_FOLDER_NAMES,
  MIME_BY_EXTENSION,
  VOICE_PROFILE_EXTENSION,
  applyMediaTags,
  assetKindFor,
  extensionOf,
  folderTagsFor,
  indexAssets,
  isVoiceProfile,
  mimeFor,
  summariseTags,
} from './assets.js';

export { globToRegExp, isGlob, matchesGlob } from './glob.js';

export { mediaManifestSchema, validateMediaManifest, MIN_BPM, MAX_BPM } from './media-manifest.js';

export {
  aacDurationMs,
  audioDurationMs,
  bufferSource,
  fileDurationMs,
  fileSource,
  flacDurationMs,
  mp3DurationMs,
  mp3FrameAt,
  mp4DurationMs,
  oggDurationMs,
  readFileMediaMeta,
  readMediaMeta,
  wavDurationMs,
} from './media-meta.js';
export type { ByteSource, MediaMetadata, Mp3Frame } from './media-meta.js';

export {
  MAX_DESCRIPTION_LENGTH,
  MAX_TAGS_PER_ASSET,
  MAX_TAG_LENGTH,
  TAG_PATTERN,
  normalizeTag,
  normalizeTags,
} from './tags.js';

export { CHARACTERS_DIR_NAME, PACK_README_FILENAME, ignoredCapabilitiesWarning, inspectPack, loadPack, validatePack } from './loader.js';
export type { PackInspection } from './loader.js';

export {
  behaviourScriptPath,
  behaviourTemplates,
  hookFileStem,
  libraryFileTemplate,
  libraryReadme,
  personaTemplate,
} from './templates.js';

export {
  LIB_RESERVED_NAMES,
  buildCharacterLibrary,
  libraryFilePath,
  libraryNameProblem,
  listedLibraryFunctions,
  normalizeLibraryPath,
  readCharacterLibrary,
  removeLibraryFile,
  writeLibraryFile,
} from './library.js';
export type { CharacterLibraryScan, ReadLibraryOptions } from './library.js';

export { functionParams, hasExports, jsDocSummary, scanExports, stripLeadingComments } from './library-source.js';
export type { ExportShape } from './library-source.js';

export {
  addAssetFile,
  removeAsset,
  scaffoldPack,
  slugify,
  writeCharacter,
  writeFileAtomic,
  writeManifest,
  writeMediaManifest,
  writeReadme,
} from './write.js';
export type { AddAssetOptions, ScaffoldOptions } from './write.js';

export {
  MAX_ARCHIVE_BYTES,
  MAX_ARCHIVE_ENTRIES,
  extractPack,
  packDirectory,
  readManifestFromArchive,
} from './archive.js';
