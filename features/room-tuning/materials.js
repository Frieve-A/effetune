// Representative octave-band coefficients. Building finishes are based on OSHA
// Technical Manual III.5, Table V-2: https://www.osha.gov/otm/section-3-health-hazards/chapter-5
// Furniture and treatments are effective model values for comparing layouts.
export const OCTAVES=[125,250,500,1000,2000,4000];
export const MATERIALS={
    plaster:[0.29,0.10,0.05,0.04,0.07,0.09], concrete:[0.01,0.01,0.015,0.02,0.02,0.02],
    wood:[0.15,0.11,0.1,0.07,0.06,0.07], plywood:[0.28,0.22,0.17,0.09,0.1,0.11],
    glass:[0.18,0.06,0.04,0.03,0.02,0.02], carpet:[0.08,0.27,0.36,0.34,0.48,0.63],
    curtain:[0.14,0.35,0.55,0.72,0.72,0.65],panel:[0.35,0.75,0.95,0.98,0.98,0.95],
    trap:[0.76,0.88,0.96,0.97,0.97,0.96],diffuser:[0.13,0.11,0.09,0.08,0.08,0.08],
    sofa:[0.27,0.42,0.59,0.67,0.68,0.67],person:[0.15,0.27,0.42,0.46,0.49,0.52],
    brick:[0.03,0.03,0.03,0.04,0.05,0.07],tile:[0.01,0.01,0.01,0.02,0.02,0.02],
    thinCurtain:[0.03,0.04,0.11,0.17,0.24,0.35],
    hybrid:[.24,.58,.7,.54,.39,.32],blind:[.04,.06,.09,.13,.17,.21],
    tatami:[.1,.16,.22,.31,.4,.44],
    open:[0.92,0.96,0.98,0.98,0.98,0.98]
};
export function displacesAir(object,placement=object.placement) {
    if(object.type==='panel'||object.type==='diffuser')return placement?.kind==='free';
    return object.type==='furniture' && (object.displacesAir===true ||
        ['cabinet','bookshelf','wardrobe','storage','table','desk','rack','tvStand','stand','tv','bed','bench','chair','partition'].includes(object.subtype));
}
export function interpolateBand(values,f) {
    const t=Math.max(0,Math.min(values.length-1,Math.log2(f/OCTAVES[0])));
    const i=Math.floor(t);
    return values[i]+((values[i+1]??values[i])-values[i])*(t-i);
}
export function faceMaterial(room,face) {
    const id=room.materials[face.id];
    return MATERIALS[id]?id:face.id.endsWith('/floor')?'wood':'plaster';
}
export function materialBands(object) {
    if(object.type==='curtain' && object.subtype==='thin') return MATERIALS.thinCurtain;
    const id=({door:'plywood',window:'glass',rug:'carpet',tatami:'tatami',seat:'person',
        bed:'sofa',chair:'sofa',cushion:'sofa',tv:'glass',reflector:'plywood',bookshelf:'diffuser'})[object.subtype] ||
        ({door:'plywood',window:'glass',rug:'carpet',seat:'person'})[object.type] ||
        (MATERIALS[object.subtype]?object.subtype:object.type);
    return MATERIALS[id] || MATERIALS.wood;
}
