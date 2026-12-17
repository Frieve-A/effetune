---
title: "Network Music and Remote Control - EffeTune"
description: "Play network music through EffeTune, receive OpenHome, UPnP AV / DLNA and AirPlay audio, send processed audio to network speakers, share music, and control playback on your local network."
lang: en
---

# Network Music and Remote Control

The desktop and Android apps can receive music from other devices on your local network and process it through your EffeTune effects, and they can send the processed sound to network speakers. OpenHome, UPnP AV / DLNA, and AirPlay reception and network output have separate settings and start disabled. AirPlay reception is available only in the desktop app. Enable only the methods you use under **Settings > Config... > Network**.

**iPhone and iPad (development build).** Allow local network access for OpenHome and DLNA. Automatic discovery requires a build signed for multicast networking. You can also enter a device description URL manually. For Cast, select one speaker or speaker group. To send sound over AirPlay, use the iOS output picker. AirPlay reception is available on desktop.

## Receive music with OpenHome

On supported desktop builds (Windows x64, macOS Intel/Apple silicon, and Linux x64) and in the Android app, EffeTune can appear as an OpenHome player to controller apps on the same local network. Open **Settings > Config... > Network**, enable **Allow OpenHome controllers on this network** (off by default), and wait until the status indicates that EffeTune is available.

**Device name** in **Network** names the network player, AirPlay receiver, and shared library. It uses this device's name by default. Enter a custom name such as `Living Room`, or clear the field to use the device's name again. UPnP AV / DLNA appears as a separate destination with a short suffix; both destinations play through the same EffeTune player.

OpenHome does not require a sign-in. While enabled, other devices on your local network can view playback metadata, edit the player queue, and control playback. If Windows Firewall asks for permission, allow EffeTune only on **Private networks**, not **Public networks**. Turn the setting off when remote control is not needed.

Controllers can add HTTP or HTTPS audio streams, manage the remote playback queue, and control play, pause, stop, skip, seek, repeat, shuffle, player volume, and mute. Player volume is shared with local and UPnP AV playback; it does not change the device's volume or effect settings. Remote audio passes through the active EffeTune effect pipeline as usual. Basic OpenHome queue and playback control has been verified with BubbleUPnP on Android; other OpenHome apps may differ in how they display services. The OpenHome destination provides an OpenHome Playlist source and does not expose effect editing, local file paths, master volume, Radio, Songcast, or multi-room sync over OpenHome.

Gapless playback is not guaranteed, and technical metadata can remain unknown until the source provides it. After sleep, wake, VPN, or network changes, the player can disappear briefly while it reconnects.

## Receive music with UPnP AV / DLNA

Enable **Allow UPnP AV / DLNA playback on this network** under **Settings > Config... > Network**. In your controller app, choose EffeTune's UPnP AV / DLNA destination and select music from a server that the device can reach. OpenHome access is a separate permission and need not be enabled.

This destination receives MP3, FLAC, PCM WAV, and AAC (ADTS or MP4/M4A) over HTTP or HTTPS. Ogg (Vorbis/Opus/FLAC), WebM (Vorbis/Opus), and audio Matroska (PCM/FLAC/MP3/Opus/Vorbis/AAC) are also supported. A supported file type still needs a supported codec; ALAC is not supported. EffeTune also receives MIDI (`.mid`, `.midi`, `.kar`), including tracks inside archives in a shared EffeTune library. For MIDI playback through EffeTune’s effects, add **SoundFont Player** and load an instrument on the receiving device as you would for local playback.

On compatible devices, EffeTune receives stereo FLAC and PCM WAV up to 192 kHz / 24 bit. Audio is converted to the processing rate if the rates differ.

Controllers can play, pause, stop, skip, seek when the source allows it, and adjust the player's volume or mute. The player volume also affects local and OpenHome music playback; it does not change the device's volume or effect settings. Selecting a new track replaces the current player queue with that track. The controller and EffeTune show the same playback state. When supplied by the music server, track tags and source audio details are also available in Visualizer’s **Track information** item.

Use this feature on a trusted local network: enabled controllers can change playback without signing in. Allow private-network firewall access when asked. Audio is not converted, and support varies by controller and source. This is an audio receiver; DLNA certification, video playback, and every DLNA format are not promised.

## Receive audio with AirPlay

Enable **Allow AirPlay audio on this network** under **Settings > Config... > Network**, then choose the **Device name** in your sender's AirPlay audio output list. The status indicates when the receiver is available or receiving audio. Keep EffeTune running and both devices on the same trusted local network. Anyone who can reach the enabled receiver can send audio without signing in.

AirPlay receives stereo audio from one sender at a time. Start and stop playback, and adjust its volume, on the sending device. Local and UPnP AV volume/mute settings apply only to file and URL playback. Once AirPlay audio is ready, it replaces the current music playback. Starting local, OpenHome, or UPnP AV music ends AirPlay reception. Ending AirPlay does not resume the previous track automatically. Closing the EffeTune Player with **×**, or using **Stop**, ends the current AirPlay session; the enabled receiver remains available for another connection.

When the sender provides them, the Player displays the track title, artist, artwork, and playback time. Hover over the track title to see additional information, such as album, composer, genre, comments, sender, and audio format. The available information depends on the sending app and content; track time updates when the sender reports it. You can also show this information in [Visualizer](visualizer.md).

**Received audio** identifies the AirPlay codec, such as ALAC or AAC-ELD. **Receiver PCM** describes the audio EffeTune receives for processing: 44.1 kHz, 16-bit stereo. These values do not describe the original music file’s quality. When supplied, **Sender volume** shows the sending device’s volume-slider position as a read-only percentage; adjust it on that device.

Network buffering and EffeTune's effects add delay, so sound may lag behind video. AirPlay 2 features, synchronized multi-room playback, screen mirroring, video, and protected content are not supported. Sender and device compatibility can vary.

AirPlay discovery requires Bonjour on Windows and macOS, or an active Avahi / DNS-SD service on Linux. The standard Windows installer supplies the discovery service if needed; portable and Microsoft Store builds require it to be already installed. On Linux, install your distribution's Avahi / DNS-SD service and enable it using the distribution's normal service tools. If the receiver is unavailable, check this requirement and private-network firewall access before trying again. Guest Wi-Fi, VPNs, or network isolation can prevent devices from finding each other.

## Send audio to network speakers

The desktop and Android apps can play the final output of your effect chain, or the sound at a Live Audio Send marker on UPnP AV / DLNA speakers and Chromecast devices at the same time as on this device. Open **Settings > Config... > Network > Network Output** and turn on **Send audio to network speakers**. Speakers found on your network appear in the list; check the ones you want to use. Each row shows whether the speaker is searching, connecting, playing, or unreachable, with a short note when something needs your attention. Supported devices are UPnP AV / DLNA renderers that accept a continuous stream, Chromecast speakers and displays, and Chromecast speaker groups.

For DLNA, choose a sample rate and bit depth your speaker supports for continuous FLAC playback, up to 192 kHz / 24 bit stereo. **Match processing rate** uses the internal rate if listed. If the sound cuts out, try the default 44.1 kHz / 16 bit. Chromecast stays at 44.1 kHz / 16 bit. Local playback is unaffected.

For quick changes, open **Network Output** beside **Player** in the toolbar. Check the speakers you want to hear and see their connection status in the same list. To listen only on your network speakers, uncheck **This device**. Check it again to restore sound on the device. Delay controls are in **Config... > Network > Network Output**.

Network speakers start a little later than this device, so EffeTune delays the sound on this device by about two seconds while sending is on, or by as much as the slowest Chromecast device needs. EffeTune measures how far behind each Chromecast device is playing and lines up the other speakers and this device with it automatically. Use **Delay (ms)** to fine-tune the timing of each speaker and of **This device** until they play together. If the speakers drift apart over a long listening session, choose **Resync** to measure and realign them.

With **Sync Visuals to Audio** on, graphs and meters follow the shared playback timing before individual **Delay (ms)** adjustments. This also works when **This device** is unchecked.

Choose either a Chromecast speaker group or the speakers that belong to it, not both. The group keeps its own members in sync, and sending to the group and to its members at the same time causes echoes. UPnP AV / DLNA speakers that do not appear in the list can be added with **Add a network device manually**, described below.

While sending is on, a **Double Blind Test** silences the network speakers so that the test is heard only on this device. The visual sync correction in the audio settings is not applied, and analysis effects such as Spectrum Analyzer display the sound about two seconds before you hear it on this device. The Visualizer stays aligned with the sound from this device.

## Choose a library and a player

In the desktop app, Android app and native iOS development build, Music Library's **Library** selector chooses **This device** or a music server on your local network. Shared EffeTune libraries offer the familiar browsing categories, search and sorting described in the [Music Library guide](music-library.md#music-on-your-network). Other music servers show the categories and folder hierarchy they publish; search and sorting are available only when the server supports them.

Use the device selector at the top of the window to choose **This device**, an OpenHome player, or a UPnP AV / DLNA player. The library and player selections are independent: you can browse music on one device and play it on another. Changing the player only changes what you control; it does not stop the previous player or move its queue. The selected player's track, queue, position and supported controls are shown. **Volume** and **Mute** control that player when supported. Changes from other controllers are reflected too.

OpenHome players keep their own queue. For a UPnP AV / DLNA player without an OpenHome queue, the EffeTune device manages the selected track sequence and sends the next track after normal playback finishes. Keep that device and the music source running. Changing the selected player does not move this sequence. If another controller replaces the music, automatic advancement ends; after a disconnection, select music again to restart. Gapless playback is not guaranteed.

You can also add a [Subsonic / OpenSubsonic music server](music-library.md#subsonic).

### Play directly or send live audio

On desktop computers A and B, enable UPnP AV reception on B first. You can play the same file in two ways without changing **Library**. A shared-library track can be used in place of the file in either example. Changing **Player** changes where you control playback; it does not move or stop an existing queue.

1. To play directly on B, select B under **Player** on A, then use **Open music files** on A to open and play the file. B processes it from the beginning of its pipeline. Stop B before trying the next example.
2. To send live audio from A, add **Live Audio Send** on A and **Live Audio Receive** on B. Select **This device** under **Player** on A and open the same file. Enable A’s **Network Output** and check B. B processes the live stream from its Receive marker; if that route is unavailable it uses the full pipeline. A’s **This device** checkbox controls local playback independently of Player.

Network Output and its delay controls apply to A’s pipeline, regardless of the selected Player. Delay helps align outputs but exact synchronization depends on the devices and network. Web file selection plays locally; use a network library to play on another Player.

## Share music folders

Open **Settings > Config... > Network**. Under **Library sharing**, select the folders to share, enable **Share selected folders on this network**, and click **Save**. Add folders to Music Library first if none are listed. Sharing starts disabled and publishes only the selected registered folders. Other devices on the same network can browse and play them without signing in. Disable sharing or deselect a folder, then click **Save** to revoke access. Keep EffeTune running on the device that holds the files.

To play individual local files without enabling library sharing, choose another player and use **Open music files**. EffeTune makes only the selected files available to that player; keep the source app running.

Sharing sends the original audio, without the source device's effects. If the destination is EffeTune, its own effects process the sound. The music server and player must be able to reach each other. An OpenHome player's own queue can continue after the controller disconnects; a sequence managed by EffeTune or a connection through an EffeTune gateway needs that device to stay running.

## Edit the selected player's effects (desktop app)

Select an EffeTune player, then open **Effect Pipeline**. Before the first connection, enable **Allow remote control** on that player under **Settings > Config... > Network** or **Settings > Remote Control...**. Choose **Connect effects** here, then choose **Allow** in the request shown on the player's computer. No pairing link is needed. The approved connection is remembered, and selecting that player later connects its effects automatically. Discovery or library sharing alone does not permit effect editing.

The effect header names the player being edited. Its supported pipeline, bypass, A/B, Undo/Redo and saved pipeline presets are available here; the IR selector uses that player's IR library. Pipeline preset saves and deletions affect that player. Individual effects offer built-in presets; individual user presets are unavailable remotely. Unsupported operations are unavailable. Another manufacturer's player can still play music, but cannot use EffeTune's effect editor.

In IR Reverb's library, **Upload file…** imports one IR file of up to 64 MiB into the selected player, and **Download** saves a single-file IR to the device you are using. True-stereo pairs can be selected but cannot be transferred. To delete IRs, open the library on the player itself. Transfers happen only when you request them; libraries are not automatically copied between devices.

If a connection drops, the selected player stays selected and editing is disabled until it reconnects. Reconnection reads its latest settings without resending unconfirmed edits. Use **Change connection**, then **Connect effects**, to reconnect. The Remote Control button continues to manage access to this computer; pairing links, the browser editor and separate remote windows remain available.

<a id="pwa"></a>

## Listen and control from the PWA

The [EffeTune PWA](https://effetune.frieve.com/effetune.html) can play music shared by the EffeTune desktop app, Android app or native iOS development build through your phone’s own EffeTune effects, or control playback and effects on registered EffeTune devices. A registered device can also provide access to other music servers and players it can reach. **Library** and the playback device both start at **This device**. The PWA uses connections you add; it does not discover devices itself.

1. On the computer, open **Settings > Remote Control...**; on Android or in the iOS development build, tap the **Remote Control** toolbar icon. Enable **Allow remote control** and choose **Copy link**. To browse its music, also share folders using **Library sharing** as described above. OpenHome controller access need not be enabled.
2. In the PWA’s playback device selector, choose **Add device…**. Paste the copied link into **Pairing link** and choose **Connect**. Allow local-network access when asked. You can use **Scan QR code** when available; otherwise paste the link. Opening the QR code with your phone’s normal camera opens the separate remote editor instead.

Choose the registered device under **Library** to use the same nine browsing views. Keep the playback device at **This device** to listen through the PWA’s effects, or choose a registered device and open **Effect Pipeline** to edit its effects. To play device A’s music on device B, add both devices and choose A as the library and B as the player. Changing selections does not stop the previous player or move its queue.

To use other servers or players through a registered device, open its **Settings > Config... > Network > Network devices in the PWA**, enable **Allow browsing other music servers** or **Allow controlling other players**, and click **Save**. Then use **Refresh** in the PWA and select the library and player independently. Add only the gateway devices needed for those connections. These permissions do not require sharing a local folder and do not allow editing another player's effects. Turn a permission off and save to revoke that access.

Open **Add device…** again to manage **Saved devices**. Use **Update connection** with a fresh link if the address or connection code changes, or **Remove** to forget a device. **Refresh** reloads availability and sharing settings. Clearing browser data removes saved devices; if storage is unavailable, registration lasts only for the current session. Older hosts may offer **Open remote editor** instead of PWA music playback.

Use a recent Chromium browser and allow local-network access. Browser support varies; see [Chrome’s local-network permission guidance](https://developer.chrome.com/blog/local-network-access) and [WebSocket support](https://developer.chrome.com/release-notes/147). HTTP links are unencrypted: use them only on a trusted network. Safari/iOS and browsers without local HTTP support need HTTPS, with a certificate matching the connection address and trusted by the browser. Browser or OS policies can still block access; scanning a QR code does not establish certificate trust.

The PWA cannot send its own local files to another player; select a network library instead. Keep the source, player, and any gateway device awake and connected. Closing the PWA does not stop playback on another device while those connections remain available. Playback on the phone depends on its supported formats and may pause when the app is in the background. For a direct Subsonic connection, use **Library > Add music server…**; see the [Music Library guide](music-library.md#subsonic).

## HTTPS and devices not found automatically

For HTTPS, open **Settings > Config... > Network > HTTPS connection** in the desktop app, Android app or native iOS development build. Use **Choose certificate…** and **Choose private key…**, enter the **HTTPS endpoint**, such as `https://music.example.com:47300`, and **Save**. A hostname without a port uses 443; the Android app requires a port from 1024 to 65535. The address must reach this device directly and match its certificate; an existing VPN can provide that connection. Use the new pairing link to add or update the PWA connection. **Test connection** checks the saved connection without starting playback. When environment variables control the connection, the settings are shown as read-only; [advanced TLS configuration](remote-v1.md#encrypted-connections) explains them.

Each browser or OS must trust the certificate. EffeTune does not install certificate authorities, configure VPN routes or router forwarding, or bypass browser restrictions. If the browser cannot connect, check the address, certificate trust, and local-network permission. The browser may not reveal which one blocked access.

If a reachable UPnP device is not discovered, use **Add a network device manually** in the same Network settings. Enter its **Device-description URL** and choose **Add**. This does not make an isolated or unreachable device accessible. Use **Remove** to remove a manually registered device.

## Network playback limits

The desktop, Android and native iOS development apps can share selected music folders. On iOS, allow local-network access. Signing with the multicast entitlement enables automatic discovery; without it, use the device-description URL to connect manually. Playback support and seeking depend on the destination and source format. EffeTune does not convert network audio; a Subsonic server may provide a converted stream. CUE sub-tracks cannot be sent as separate network tracks. MusicXML files cannot be streamed from a shared library. Gapless and synchronized multi-room playback are not guaranteed. If a server or player disappears, check that it is awake, reachable, and allowed through the private-network firewall, then refresh the device list. Sharing stops when the source app exits or its device sleeps. On Android, library sharing and music reception work while EffeTune is on screen or playing; if you leave the app with nothing playing, Android may pause them. On iOS, switching to another app while nothing is playing can cause the system to suspend EffeTune. Sharing and reception can stop even while the device stays awake.

When sending audio to network speakers, keep these points in mind:

- Speakers of different types, such as a UPnP AV / DLNA speaker and a Chromecast device, are not aligned automatically; adjust **Delay (ms)** by ear.
- Speakers can drift apart slowly over a long listening session. Choose **Resync** to realign them. Chromecast devices keep playing while EffeTune measures them again, and the timing changes only once, when the measurement is done; UPnP AV / DLNA speakers may pause briefly. While speakers are being synced, including when EffeTune corrects the timing automatically during playback, the **Network Output** button in the toolbar blinks and **Config... > Network > Network Output** shows that syncing is in progress.
- Chromecast devices start playing within a few seconds after sending begins. EffeTune measures how far behind each device is playing and holds back this device and the other speakers to match. A device that falls more than six seconds behind is restarted automatically.
- If one Chromecast device keeps switching between connecting and unreachable while your other speakers play, that device itself is refusing the stream. In the Google Home app, make sure its Digital Wellbeing filters allow all music, then restart the device.

[← Back to README](../README.md)
