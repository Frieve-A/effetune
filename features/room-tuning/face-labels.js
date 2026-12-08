export function faceLabel(project,id,translate) {
    const [solidId,partId]=String(id).split('/');
    const solid=project.room.solids.find(s=>s.id===solidId);
    if(!solid)return translate('face');
    const index=solid.vertices.findIndex(v=>v.edgeId===partId);
    const prefix=project.room.solids.length>1?(project.room.solids.indexOf(solid)+1)+'. ':'';
    if(index>=0){
        if(solid.vertices.length===4 && project.room.solids.filter(s=>s.role==='air').length===1 && solid.role==='air') {
            const edges=solid.vertices.map((a,i)=>{const b=solid.vertices[(i+1)%4];return {x:b.x-a.x,y:b.y-a.y};});
            const rectangular=edges.every((d,i)=>{
                const e=edges[(i+1)%4];return Math.abs(d.x*e.x+d.y*e.y)<.08*Math.hypot(d.x,d.y)*Math.hypot(e.x,e.y);
            });
            const seat=project.objects.find(o=>o.type==='seat'&&project.current[o.id]);
            const left=project.objects.find(o=>o.channel==='L'),right=project.objects.find(o=>o.channel==='R');
            const a=seat&&project.current[seat.id], l=left&&project.current[left.id],r=right&&project.current[right.id];
            if(rectangular && a && l && r){
                const angle=(solid.rotation.z||0)*Math.PI/180,c=Math.cos(angle),s=Math.sin(angle);
                const directions=edges.map(d=>({x:d.y*c+d.x*s,y:d.y*s-d.x*c}));
                const rank=(vec,i)=>(directions[i].x*vec.x+directions[i].y*vec.y)/Math.hypot(directions[i].x,directions[i].y);
                const forward={x:(l.x+r.x)/2-a.x,y:(l.y+r.y)/2-a.y}, leftward={x:l.x-r.x,y:l.y-r.y};
                const order=[0,1,2,3].sort((i,j)=>rank(forward,j)-rank(forward,i));
                const rest=order.slice(1,-1).sort((i,j)=>rank(leftward,j)-rank(leftward,i));
                return translate(index===order[0]?'wallFront':index===order[3]?'wallBack':index===rest[0]?'wallLeft':'wallRight');
            }
        }
        return prefix+translate('wall')+' '+String.fromCharCode(65+index%26);
    }
    const top=solid.tops.findIndex(t=>t.id===partId);
    return prefix+(top>=0?translate('top')+(solid.tops.length>1?' '+(top+1):''):translate('floor'));
}

export function roomSelectionLabel(project,selection,translate) {
    if(!selection)return '';
    const {solidId,kind,id}=selection;
    const index=project.room.solids.findIndex(s=>s.id===solidId);
    const solid=project.room.solids[index];
    if(!solid)return '';
    if(kind==='wall'||kind==='top'){
        const name=faceLabel(project,solidId+'/'+id,translate);
        const top=kind==='top'&&solid.tops.find(t=>t.id===id);
        return top?name+' · '+Number(top.slope.toFixed(1))+'°':name;
    }
    const prefix=project.room.solids.length>1?(index+1)+'. ':'';
    if(kind==='solid')return (index+1)+'. '+translate(solid.role);
    if(kind==='vertex')return prefix+translate(kind)+' '+(solid.vertices.findIndex(v=>v.id===id)+1);
    if(kind==='opening'){
        const opening=project.room.openings.find(o=>o.id===id);
        return prefix+translate(opening?.type||kind);
    }
    return prefix+translate(kind);
}
