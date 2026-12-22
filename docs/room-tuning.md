---
title: "Room Tuning - EffeTune"
description: "Compare speaker and seat positions and acoustic treatments in a model of your listening room, then carry out the changes with measured distances."
lang: en
---

# Room Tuning

Use **Settings > Room Tuning** to try physical changes before moving the furniture. If bass is weak at the main seat, for example, compare moving the sofa with moving both speakers. You can start with a tape measure. The model predicts how each layout changes the sound.

Use placement to reduce deep bass dips, then use Room EQ to turn down remaining peaks. [Room EQ](plugins/eq.md#room-eq)

## Model your room

Room Tuning opens a saved room automatically when one is available. Press Esc in the setup wizard to cancel without adding a room.

Give a new room a name so you can select it again in **Project**. If a name is already in use, EffeTune adds a number to distinguish it.

For an L-shaped or irregular room, start with the largest rectangle that fits inside the walls and includes the speakers. Enter its width, depth and ceiling height. Add the remaining space later in **Room** using **Add room space**.

Use **Length unit** to choose centimetres or inches, then enter the **inside** width, depth and ceiling height of the listening area. The wizard places the speaker wall at the top of the floor plan. For a sloped ceiling, use the diagram to find the low and high points to measure. The floor plan shows the ridge or the high edge and slope direction as you change the ceiling's shape or orientation. Choose the room's use and the kind of home you live in to set a starting wall construction. You can refine the construction and individual surfaces in **Room**. If the room opens directly into another space, such as a dining area with no dividing wall, enter that space's width and depth to include it in the L-shaped floor plan.

Under **Current layout**, enter the distances from the walls to a speaker and the main seat. Clear **Maintain speaker symmetry** to enter separate wall distances for the left and right speakers. Choose **Use initial positions** to start with the suggested positions.

In **Room**, use **Floor plan** to edit the room outline, doors and windows. The wall names follow the listening direction from the main seat toward the speakers. Drag inside the room to move the entire room without changing its shape. Drag a wall to move it parallel to its original position. To add a vertex, double-click the wall, or touch and hold it and choose **Add vertex**. You can also select the wall and choose **Add vertex** from **⋯**, or **Insert vertex** in the inspector. Furniture appears faintly as a reference. Open **Objects** to move it.

Choose **Ceiling plan** to see the ceiling planes and slope directions. Select a plane to set its height and slope. On a sloped plane, drag the reference line to move it or one end to turn it. Select visible surfaces in a section, an elevation or 3D to check their heights. In the ceiling plan or an elevation, drag a ridge up or down to adjust the slopes on either side.

Add air volumes for recesses and raised ceilings, or solids for columns, beams and platforms. Set the material per surface, place doors, windows and large openings, and estimate the amount of small furnishings. These affect the predicted reflections and decay. In 3D, look for glass and a frame on windows, a handle on doors and a clear gap in the wall for open passages. **Rebuild from template…** replaces the room geometry and can be undone.

## Record the layout and try a change

Use **Current** for the room as it stands. In **Objects**, add the stereo pair, subwoofers, listening seats, furniture and existing treatments. Set each seat's ear height, speaker direction and tilt, and the crossover used with a subwoofer. When the speakers aim at the main seat, adjust **Aim offset** to fine-tune toe-in. The aim follows the seat when it moves. Set **Speaker radiation** for the prediction. Choose **Box speaker** for a conventional enclosure, **Omnidirectional** for a speaker that radiates in all directions, or **Dipole** for one that radiates in opposite phase to the front and back.

Use **Search items** or narrow the list by **Category**, then select an item and click **Add**. To redirect a side-wall reflection, place a **Reflector** near the reflection point and adjust **Rotation** or **Tilt** while watching **First reflections**. Keep the panel free-standing. Rotation on a wall turns it within the wall plane. The prediction accounts for open space under tables and between shelves in audio racks. Panel absorption and scattering are estimates. The 3D view shows individual slats and diffuser blocks for identification.

Select a piece of furniture and use **Rotation** to turn it horizontally, **Tilt** to tip it forward or back, and **Roll** to lean it sideways. You can also drag the three rings in 3D. Furniture resting on the floor stays in contact as you rotate it. If you raise it first, the center of its base stays at the height you set.

Select a subwoofer in **Objects** to set its **Time alignment**, **Gain (dB)** and **Polarity**. **Automatic** aligns its arrival with the main speakers at the main seat. Select **Manual** to enter the **Delay (ms)** set on your equipment. A gain above 0 dB raises that subwoofer’s level. Select **Inverted** if its polarity is reversed. These settings apply to both **Current** and **Plan** and affect the prediction. Set the actual controls on your equipment separately.

Mount a panel on a wall or ceiling, a rug on the floor or a bass trap in a corner. Select its mounting location, distance along the surface or edge, dimensions, rotation and air gap as applicable. The mount follows edits to its supporting surface. Check the object's position if a surface disappears.

Select **Plan** in the **Current** / **Plan** switch before trying another placement. Changing tabs keeps the selected layout active. Positions and enabled objects can differ between layouts. Turn an object off in the object list to exclude it from the active layout while keeping its settings. The speakers and main seat must stay enabled. Room shape, object dimensions and materials apply to both layouts. Choose **Duplicate** from **Project actions** to save a copy. The menu also lets you export and import rooms. Edits are saved automatically on this device.

Move or turn each speaker independently, including when the pair sits at an angle to the walls. Select both speakers and drag to move the pair together without changing their spacing.

In a 2D view, choose a **Snap grid** spacing, a fraction of a building module, or **Custom**. Dots mark the grid. Hold Alt to drag freely.

| To do this | Use this control |
|---|---|
| Locate a room or object | Hover over a row in the **Room geometry** or **Objects** list to highlight the corresponding room or object in the views. Your selection stays the same. |
| Select objects | Click or tap to select. Shift-click to add or remove an object, or turn on **Multi-select** and tap it in the drawing or object list. Drag from empty space to draw a selection box with the mouse, or use one finger in a 2D view with **Multi-select** on. Tap empty space to clear the selection. For overlapping objects, Ctrl/Cmd-click to cycle through them or choose one from the list. You can drag the selected object even when another object is in front of it. |
| Move or resize | Drag the object or its handles with the mouse or one finger. To move a group, drag a selected object. Hold Shift for proportions, Ctrl/Cmd for resizing from the center, or Alt to disable snapping. With the grid off, Alt-drag duplicates eligible objects. On a touchscreen, use **Duplicate** in the edit menu, then drag the copy. Arrow keys move one grid step, or 1 cm with the grid off. Hold Shift for ten steps. |
| Rotate or enter exact dimensions | Drag the rotation handle with the mouse or one finger. Shift snaps to 15°. Use the inspector for exact positions, dimensions, angles and distances from walls. |
| Change perspective | The floor plan shows horizontal placement. Front and side elevations show height. Move or turn the section line on the floor plan to inspect a slice. In 3D, right-drag to orbit. On a touchscreen, drag from empty space with one finger, or turn on **Orbit** (↻) to rotate from anywhere in the view. Choose **From the seat** to look from the main seat. Use **Reset view** to return to the selected standard angle. |
| Navigate a drawing | In 2D, right-drag or scroll to pan. Shift-scroll pans horizontally. In 3D, Shift-right-drag to pan or scroll to zoom. In any view, middle-drag, hold Space and drag, or select **Pan** and drag. With nothing selected, the arrow keys pan the view. Hold Shift for larger steps. Ctrl/Cmd-scroll zooms at the pointer. On a touchscreen, drag from empty space with one finger in 2D with **Multi-select** off, or drag with two fingers in any view. Pinch or use **+** and **−** to zoom. Choose **Fit** to show the whole drawing. The keyboard shortcuts are +, − and 0. |
| Open the edit menu | Right-click or touch and hold an object or room part. Choose **⋯** in the toolbar to open the menu for the current selection. |
| Copy, delete or undo | In **Objects**, use the edit menu to copy, cut, paste, duplicate or select all. The shortcuts are Ctrl/Cmd+C, X, V, D and A, respectively. You can paste copied objects after opening another project. Use the edit menu or Delete to remove objects or room parts that can be deleted. Use **Undo** and **Redo** on the toolbar or press Ctrl/Cmd+Z or Ctrl/Cmd+Y. |

## Read the prediction

Select a movable object to see the placement map. The colours show how the score would change from the object's present position. The legend shows which end of the scale is better. A dotted outline marks the movement range on the floor plan. The ★ marks the best spot within that range. Faded cells are outside it. Uncoloured cells are unavailable under the placement rules, and the legend gives the most common reason when available. For a symmetric speaker pair, the map evaluates mirrored moves. A sofa and its seats move together. In the view toolbar, choose **Fine** under **Mesh** for more detail at the cost of a longer calculation. Solid furniture uses a coarse mesh. Switch to an elevation to compare heights.

**First reflections** shows the path, delay and level of each reflection. In the **Reflections** graph, hover over a vertical line for the displayed layout to highlight the corresponding path in the floor plan and 3D view.

**Seat map** compares bass with the main seat. Select a mode in **Bass decay** to see where pressure is strongest and check the relative level at the main seat. When the prediction identifies the direction of a lingering resonance, select that explanation to inspect its pressure map.

Use **Response** to locate bass dips by frequency, **Seats** to compare listening positions, **Reflections** to see how soon sound reflects off each surface, **Reverb** to compare decay times across frequency bands and **Bass decay** to find lingering low notes. Choose a seat and source when reading a response.

In **Response** and **Seats**, set **Compare** to **Channels**, then choose **Current** or **Plan** under **Layout**. The left and right curves share the same scale. The larger the vertical gap at a frequency, the greater the level difference. Choose **Layouts** to compare the same source across layouts.

To hear how moving the seat changes the decay of bass notes, use [Room Tuning Reverb](plugins/reverb.md#room-tuning-reverb) to compare **Current** and **Plan** with the same music.

Choose a saved measurement under **Measurement overlay** in the prediction graph. **Response** and **Seats** show the saved response on the right-hand dB axis. Compare the shapes of the curves. **Reflections**, **Reverb** and **Bass decay** use a saved impulse response. If several points are available, choose a **Measurement point**. The scales on the left and right match in these three graphs. In **Reflections**, the prediction uses the direct sound as its reference. The measured curve shows energy in windows of about 0.1 ms relative to the reference peak, usually the direct sound. **Reverb** estimates decay by octave, and **Bass decay** uses one-third-octave bands. A missing dot means there was too little usable signal to estimate a decay time.

### Prediction assumptions and limits

At low frequencies, Room Tuning calculates how sound waves interact within the room's shape. Around the transition frequency, it blends this calculation into an estimate based on reflection paths and the statistical buildup of reverberation. The higher part of the **Response** curve can look flat, for example above 200 Hz, because this estimate smooths out finer peaks and dips. The vertical shaded strip in the full-range view marks the transition. The shading that follows each curve shows how much the prediction varies when dimensions, positions and damping change slightly in the model.

- **Deepest bass dip** is the lowest point relative to the surrounding bass response at the main seat. A value closer to 0 dB means a shallower dip.
- **Seat-to-seat variation** describes how much bass varies between listening positions. A smaller value means more similar bass at different seats.
- **Early reflections vs direct sound** compares the combined level of first reflections reaching the main seat within 20 ms of the direct sound with the level of that direct sound. A negative value means the reflections are quieter than the direct sound. A lower value means weaker reflections.
- **Reverberation time** estimates how long sound takes to decay by 60 dB. A living room targets 0.30–0.60 s. The target for a dedicated listening room also depends on its size.
- **Left–right difference** compares each speaker's distance and angle from the main seat. Smaller differences mean a more symmetric layout.
- **Sweet spot width** estimates the side-to-side range around the main seat where the center of the stereo image stays in nearly the same place. A wider sweet spot gives you more room to move. Narrowing the angle between the speakers as seen from the main seat can increase the width. For scoring, the width is capped at what a 60° layout gives at the same distance. Even a 60° layout falls short of full marks at close range. Moving farther from the speakers can widen the sweet spot.
- **Overall score** weights the predicted results by the importance you set in **Optimize**. Compare scores only within the same room and with the same weights. Scores in **Changes so far** reflect the weights in use when each change was recorded. Verify important changes with a measurement in the actual room.

## Carry out a plan

In **Optimize**, choose an **Objective** preset to set the importance of all six results at once. Use the sliders to adjust each one from 0 to 100. Higher values give that result more influence on the overall score. After changing these settings, run the search again to find candidates.

Set how much each object can move. Fix objects that must stay in place. Limited movement searches near the current position, while free movement searches the room. Enable height changes and set limits only where practical. Reserve walkways with a keep-clear area. Enable **Maintain speaker symmetry** for mirrored moves in placement maps and recommendations. Manual edits remain independent.

Choose **Create recommended plan** to apply the top suggestion and open **Plan**. To compare options first, choose **Find candidates** in **Optimize**, then preview one and apply it to the plan. If you allow additions, Room Tuning checks whether acoustic panels, bass traps or other treatments improve the overall score, even when reverberation is within the target range. It can suggest treatments alone. Choose **Move existing objects only** to work with the objects you already have. If more absorption is needed, the app shows approximately how many panels to add. The estimate uses the size and absorption of the suggested panel, with the default panel as a reference when none is suggested.

With **Allow additions and removals**, the search compares absorption and diffusion at first reflection points and considers curtains sized to your windows. When reverberation is too short, it also tries reflectors on absorbent walls. It can suggest removing a movable treatment, such as a panel or rug, if that improves the overall score. Applying a removal turns the item off in **Plan** and leaves **Current** unchanged.

Check what each candidate moves and use the short explanation of the main predicted problem to understand what the plan is addressing. A recommendation is more dependable when its improvement holds across the tested variations. Treatment suggestions show the size and mounting location. Choose **Apply through this step** on a later treatment suggestion to include the preceding treatments as well.

Choose **Show on plan** on a step in the **Plan** tab to see the affected objects and where they go. Use the distances, angles and mounting details while you make the changes. The predictions assume that you complete each step in order, with the last step reaching the **Plan** result. The step cards show the change in score and any result that worsens. The returns graph shows how much the next step adds. Use **Done — update Current** to update **Current**. If you reached a different position, choose **Enter actual position** before completing the step. Choose **Cancel this step** to remove it from **Plan**. To revisit completed work, open **Changes so far** to see dates, summaries and scores.

Choose **Export work sheet** in **Project actions** to save the floor plan, numbered steps, distances and items to add in one HTML file. Open it in a browser and choose **Print** to print on paper or save as a PDF. Long instructions flow onto additional pages. Use **Copy plan image** to copy the floor plan on its own.

## Verify with a measurement

Once the room is arranged, go to the measurement controls after the steps in the **Plan** tab. Choose **Verify with a measurement** to assign a saved result to the matching seat and source and compare the measured and predicted curves. Use the displayed wall distances and ear height to place the microphone. To take a fresh reading, choose **Open Acoustic Measurement** from the same controls. Save your reading and choose **Back to Room Tuning**. The same project opens with the new reading selected for assignment.

If your measurement includes an impulse response, use **Calibrate materials** to adjust the room's estimated absorption. For each frequency band, the table shows **Before calibration**, **Measured** and **After calibration**. [Acoustic Measurement](measurement.md)
