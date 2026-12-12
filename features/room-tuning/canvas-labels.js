export function placeCanvasLabels(labels, width, height, measure, avoid=[]) {
    const placed = [];
    const margin = 2, labelHeight = 16;
    for (const label of labels.toSorted((a, b) => b.strength - a.strength)) {
        const labelWidth = Math.ceil(measure(label.text)) + 6;
        if (labelWidth + 2 * margin > width || labelHeight + 2 * margin > height) continue;
        if (label.x < 0 || label.x > width || label.y < 0 || label.y > height) continue;
        const offsets=avoid.length?[[0,0],[0,-19],[0,19],[-labelWidth/2-8,0],[labelWidth/2+8,0],[0,-38],[0,38]]:[[0,0]];
        for(const [dx,dy] of offsets){
            const left = Math.max(margin, Math.min(width - labelWidth - margin, label.x + dx - labelWidth / 2));
            const top = Math.max(margin, Math.min(height - labelHeight - margin, label.y + dy - labelHeight / 2));
            const right = left + labelWidth, bottom = top + labelHeight;
            const overlaps=other=>left<other.right && right>other.left && top<other.bottom && bottom>other.top;
            if(avoid.some(overlaps)||placed.some(overlaps))continue;
            placed.push({ ...label, left, top, right, bottom });break;
        }
    }
    return placed;
}

export function drawCanvasLabels(ctx, labels, width, height, background, avoid) {
    ctx.save();
    ctx.font = '12px Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const { left, top, right, bottom, text, color } of placeCanvasLabels(labels, width, height, value => ctx.measureText(value).width,avoid)) {
        ctx.fillStyle = background;
        ctx.fillRect(left, top, right - left, bottom - top);
        ctx.fillStyle = color;
        ctx.fillText(text, (left + right) / 2, (top + bottom) / 2);
    }
    ctx.restore();
}
