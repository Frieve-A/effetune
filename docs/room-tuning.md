---
title: "Room Tuning - EffeTune"
description: "Compare speaker and seat positions and acoustic treatments in a model of your listening room, then carry out the changes with measured distances."
lang: en
---

# Room Tuning

Use **Settings > Room Tuning** to try physical changes before moving the furniture. If bass is weak at the main seat, for example, compare moving the sofa with moving both speakers. You can start with a tape measure. The model predicts how each layout changes the sound.

## Model your room

Enter the **inside** width, depth and ceiling height of the listening area. For a sloped roof, enter its low and high points. Choose the room type, indicate whether an adjoining space is open, and choose the wall construction. An open adjoining room extends the starting footprint into an L. Adjust its dimensions to match your home.

In **Room**, use **Floor plan** to edit the room outline, doors and windows. Drag a wall to move it parallel to its original position, or double-click it to add a vertex. Furniture appears faintly as a reference. Switch to **Layout** to move it.

Choose **Ceiling plan** to see the ceiling planes and slope directions. Select a plane to set its height and slope. On a sloped plane, drag the reference line to move it or one end to turn it. Select visible surfaces in a section, an elevation or 3D to check their heights. In the ceiling plan or an elevation, drag a ridge up or down to adjust the slopes on either side.

Add air volumes for recesses and raised ceilings, or solids for columns, beams and platforms. Set the material per surface, place doors, windows and large openings, and estimate the amount of small furnishings. These affect the predicted reflections and decay. **Rebuild from template…** replaces the room geometry and can be undone.

## Record the layout and try a change

Use **Current** for the room as it stands. Add the stereo pair, subwoofers, listening seats, furniture and existing treatments in **Layout**. Set the ear height of each seat, speaker direction and tilt, and the crossover used with a subwoofer. Mount a panel on a wall or ceiling, a rug on the floor or a bass trap in a corner. Select its mounting location, distance along the surface or edge, dimensions, rotation and air gap as applicable. The mount follows edits to its supporting surface. Check the object's position if a surface disappears.

Switch to **Plan** before trying another placement. Positions and additions in Plan can differ from Current. Room shape, object dimensions and materials apply to both. Choose **Duplicate** from the **Project** menu to save a copy. The menu also lets you export and import rooms. Edits are saved automatically on this device.

| To do this | Use this control |
|---|---|
| Select objects | Click, Shift-click to add or remove, drag empty space to enclose objects, Ctrl/Cmd-click to cycle through overlaps. |
| Move or resize | Drag the object or its handles. Hold Shift for proportions, Ctrl/Cmd for resizing from the center, or Alt to disable snapping. Alt-drag duplicates eligible objects. Arrow keys move one grid step, or 1 cm with the grid off. Hold Shift for ten steps. |
| Rotate or enter exact dimensions | Drag the rotation handle. Shift snaps to 15°. Use the inspector for position, size, tilt and distances from walls. |
| Change perspective | The floor plan shows horizontal placement. Front and side elevations show height. Move or turn the section line on the floor plan to inspect a slice. In 3D, right-drag to orbit, middle-drag or Space-drag to pan, and scroll to zoom. |
| Navigate a drawing | Scroll to pan, Ctrl/Cmd-scroll to zoom at the pointer, or select **Pan** and drag. On a touchscreen, drag two fingers to pan or pinch to zoom. Use +, − or 0 to zoom or fit. |
| Repeat or undo an edit | Ctrl/Cmd+C, X, V and D copy, cut, paste and duplicate. Delete removes the selection. Ctrl/Cmd+Z and Y undo and redo. |

## Read the prediction

Select one movable unit to see the placement map. Its values are changes in score relative to the present position. A symmetric pair moves together, as do a sofa and the seats on it. Switch to an elevation to compare heights. **First reflections** shows paths through reflecting surfaces, their delays and levels. **Seat map** compares bass with the main seat. Select a mode in **Bass decay** to see where pressure is strongest.

Use **Response** to locate bass dips by frequency, **Seats** to compare listening positions, **Reflections** to inspect early arrivals, **Reverb** to compare decay times across frequency bands and **Bass decay** to find lingering low notes. Choose a seat and source when reading a response. The bass band shows sensitivity to small changes. Compare the two layouts using dip depth, seat variation, reflection level, reverberation time and left–right differences. The score ranks predicted changes within this room. Actual results depend on the dimensions, materials and positions you supplied.

## Carry out a plan

Start with **Find recommendations** or choose an objective in **Optimize**. Fix objects that must stay in place. Limited movement searches near the current position, while free movement searches the room. Enable height changes and set limits only where practical. Reserve walkways with a keep-clear area. Enable **Maintain speaker symmetry** for mirrored moves, or turn it off to adjust each speaker separately.

Preview a candidate and apply it to Plan. **Robust** means its improvement survives the tested variations. **Uncertain** means that small changes may reverse it. Use the wall clearances and angles in the action list. Mark each step done, enter the actual position you achieved, or skip it. The list updates after each decision. The returns graph shows how much the next step adds.

Once the room is arranged, select a saved measurement for the matching seat and source to compare the measured and predicted curves. An impulse response also allows calibration of the room's estimated absorption. Take a new measurement after moving equipment. Use Room EQ for any remaining correction. [Acoustic Measurement](measurement.md) · [Room EQ](plugins/eq.md#room-eq)
