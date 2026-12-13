import type { CapabilityModuleSpec } from '@rp/shared';
import { chatModule } from './chat.js';
import { helpModule } from './help.js';
import { stateModule } from './state.js';
import { packModule } from './pack.js';
import { timersModule } from './timers.js';
import { memoryModule } from './memory.js';
import { llmModule } from './llm.js';
import { displayModule } from './display.js';
import { mediaModule } from './media.js';
import { uiModule } from './ui.js';
import { systemModule } from './system.js';
import { wallpaperModule } from './wallpaper.js';
import { browserModule } from './browser.js';
import { inputModule } from './input.js';
import { presenceModule } from './presence.js';
import { screenModule } from './screen.js';
import { calendarModule } from './calendar.js';
import { webModule } from './web.js';
import { eventsModule } from './events.js';
import { avatarModule } from './avatar.js';
import { widgetsModule } from './widgets.js';
import { voiceModule } from './voice.js';
import { desktopModule } from './desktop.js';
import { filesModule } from './files.js';
import { moodModule } from './mood.js';
import { routineModule } from './routine.js';
import { messagingModule } from './messaging.js';
import { webcamModule } from './webcam.js';
import { cryptoModule } from './crypto.js';
import { secretsModule } from './secrets.js';
import { oauthModule } from './oauth.js';
import { visionModule } from './vision.js';
import { toysModule } from './toys.js';
import { todoModule } from './todo.js';
import { locationModule } from './location.js';
import { phoneModule } from './phone.js';
import { lockModule } from './lock.js';
import { cameraModule } from './camera.js';
import { imagesModule } from './images.js';
import { videosModule } from './videos.js';

export {
  chatModule, helpModule, stateModule, packModule, timersModule, llmModule, memoryModule, displayModule,
  mediaModule, uiModule, wallpaperModule, browserModule, inputModule,
  presenceModule, screenModule, calendarModule, webModule, eventsModule, avatarModule, widgetsModule,
  voiceModule, desktopModule, filesModule, moodModule, routineModule, messagingModule, webcamModule,
  cryptoModule, secretsModule, oauthModule, visionModule, toysModule, todoModule, locationModule,
  phoneModule, lockModule, cameraModule, imagesModule, videosModule,
  systemModule,
};

/** All standard modules in their canonical (prompt) order: v1 modules, then the phase-2 "living" modules, `system` last. */
export const standardModules: readonly CapabilityModuleSpec[] = [
  chatModule,
  helpModule,
  stateModule,
  packModule,
  timersModule,
  llmModule,
  memoryModule,
  displayModule,
  mediaModule,
  uiModule,
  wallpaperModule,
  browserModule,
  inputModule,
  presenceModule,
  screenModule,
  visionModule,
  calendarModule,
  webModule,
  secretsModule,
  oauthModule,
  eventsModule,
  avatarModule,
  widgetsModule,
  voiceModule,
  desktopModule,
  filesModule,
  moodModule,
  routineModule,
  messagingModule,
  webcamModule,
  cryptoModule,
  toysModule,
  todoModule,
  locationModule,
  phoneModule,
  lockModule,
  cameraModule,
  imagesModule,
  videosModule,
  systemModule,
];
