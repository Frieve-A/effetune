/* Finite-volume Neumann operator in mass-normalised coordinates, M^-1/2 K M^-1/2.
 * Blocks are column-major. All workspace belongs to the calling worker. */
#include <wasm_simd128.h>

static double inner(int n, const float *a, const float *b) {
    double total = 0;
    int i = 0;
    while (i + 3 < n) {
        int end = i + 4096 < n ? i + 4096 : n;
        v128_t sum = wasm_f32x4_splat(0);
        for (; i + 3 < end; i += 4)
            sum = wasm_f32x4_add(sum, wasm_f32x4_mul(wasm_v128_load(a + i), wasm_v128_load(b + i)));
        total += wasm_f32x4_extract_lane(sum, 0) + wasm_f32x4_extract_lane(sum, 1) +
                 wasm_f32x4_extract_lane(sum, 2) + wasm_f32x4_extract_lane(sum, 3);
    }
    for (; i < n; i++) total += (double)a[i] * b[i];
    return total;
}

static void axpy(int n, float *out, const float *a, float k) {
    for (int i = 0; i < n; i++) out[i] += k * a[i];
}

static void apply(int n, int nx, int ny, const float *matrix, const float *a, float *out) {
    for (int i = 0; i < n; i++) out[i] = matrix[i] * a[i];
    const int stride[3] = {1, nx, nx * ny};
    for (int d = 0; d < 3; d++) {
        const float *edge = matrix + (d + 1) * n;
        int s = stride[d];
        for (int i = 0; i < n - s; i++) out[i] -= edge[i] * a[i + s];
        for (int i = 0; i < n - s; i++) out[i + s] -= edge[i] * a[i];
    }
}

/* Chebyshev T_degree with the stop band mapped to [-1,1]. */
void filter_modes(int n, int nx, int ny, const float *matrix, int m, float *q,
                  float *work, double cutoff, double upper, int degree) {
    float mid = (float)((upper + cutoff) * 0.5);
    float inv = (float)(2.0 / (upper - cutoff));
    for (int j = 0; j < m; j++) {
        float *v = q + j * n;
        float *old = work, *next = work + n;
        apply(n, nx, ny, matrix, v, next);
        for (int i = 0; i < n; i++) {
            old[i] = v[i];
            v[i] = (mid * v[i] - next[i]) * inv;
        }
        for (int step = 1; step < degree; step++) {
            apply(n, nx, ny, matrix, v, next);
            for (int i = 0; i < n; i++) {
                float t = 2 * (mid * v[i] - next[i]) * inv - old[i];
                old[i] = v[i];
                v[i] = t;
            }
        }
    }
}

/* Modified Gram-Schmidt, a symmetric Jacobi solve in the small projected
 * subspace, then rotate the block into the Ritz basis. */
void ritz_modes(int n, int nx, int ny, const float *matrix, int m, float *q,
                float *work, double *small, double *eigenvalues) {
    double *rot = small + m * m;
    for (int j = 0; j < m; j++) {
        float *v = q + j * n;
        for (int k = 0; k < j; k++) {
            float *u = q + k * n;
            axpy(n, v, u, (float)-inner(n, v, u));
        }
        double length = __builtin_sqrt(inner(n, v, v));
        float inv = length > 1e-15 ? (float)(1 / length) : 0;
        for (int i = 0; i < n; i++) v[i] *= inv;
    }
    for (int j = 0; j < m; j++) {
        apply(n, nx, ny, matrix, q + j * n, work);
        for (int k = 0; k <= j; k++)
            small[j*m+k] = small[k*m+j] = inner(n, q + k*n, work);
        for (int k = 0; k < m; k++) rot[j*m+k] = j == k;
    }
    for (int sweep = 0; sweep < 30; sweep++) {
        double largest = 0;
        for (int a = 0; a < m; a++) for (int b = a + 1; b < m; b++) {
            double h = small[a*m+b];
            if (__builtin_fabs(h) < 1e-8) continue;
            if (__builtin_fabs(h) > largest) largest = __builtin_fabs(h);
            double tau = (small[b*m+b] - small[a*m+a]) / (2*h);
            double t = (tau >= 0 ? 1 : -1) / (__builtin_fabs(tau) + __builtin_sqrt(1+tau*tau));
            double c = 1 / __builtin_sqrt(1+t*t), s = t*c;
            small[a*m+a] -= t*h;
            small[b*m+b] += t*h;
            small[a*m+b] = small[b*m+a] = 0;
            for (int k = 0; k < m; k++) {
                if (k != a && k != b) {
                    double x = small[a*m+k], y = small[b*m+k];
                    small[k*m+a] = small[a*m+k] = c*x-s*y;
                    small[k*m+b] = small[b*m+k] = s*x+c*y;
                }
                double x = rot[a*m+k], y = rot[b*m+k];
                rot[a*m+k] = c*x-s*y;
                rot[b*m+k] = s*x+c*y;
            }
        }
        if (largest < 1e-7) break;
    }
    for (int j = 0; j < m; j++) eigenvalues[j] = small[j*m+j];
    // Store each rotation vector contiguously and reuse a tile of Q across all outputs.
    for (int start = 0; start < n; start += 512) {
        int count = n - start < 512 ? n - start : 512;
        for (int j = 0; j < m; j++) {
            float *v = work + j*n + start;
            for (int i = 0; i < count; i++) v[i] = 0;
            for (int k = 0; k < m; k++) axpy(count, v, q + k*n + start, (float)rot[j*m+k]);
        }
    }
    for (int i = 0; i < n*m; i++) q[i] = work[i];
}

/* Solve the static high-mode remainder with CG after projecting the
 * interpolation source off all retained mass-normalised modes. */
void residual_field(int n, int nx, int ny, const float *matrix, int m, const float *q,
                    float *rhs, float *out, float *work, int iterations) {
    float *p = work, *ap = work+n;
    for (int j = 0; j < m; j++) axpy(n, rhs, q+j*n, (float)-inner(n, rhs, q+j*n));
    for (int i = 0; i < n; i++) { p[i] = rhs[i]; out[i] = 0; }
    double r2 = inner(n, rhs, rhs), threshold = r2 * 1e-10;
    for (int j = 0; j < iterations && r2 > threshold; j++) {
        apply(n, nx, ny, matrix, p, ap);
        double curvature = inner(n, p, ap);
        if (curvature <= 1e-18) break;
        float alpha = (float)(r2 / curvature);
        axpy(n, out, p, alpha);
        axpy(n, rhs, ap, -alpha);
        double next = inner(n, rhs, rhs);
        float beta = (float)(next / r2);
        for (int i = 0; i < n; i++) p[i] = rhs[i] + beta*p[i];
        r2 = next;
    }
    for (int j = 0; j < m; j++) axpy(n, out, q+j*n, (float)-inner(n, out, q+j*n));
}
