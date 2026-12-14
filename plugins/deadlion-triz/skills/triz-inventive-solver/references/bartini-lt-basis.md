# Bartini's LT Basis: Analytical Search for X-Element Properties

Read this reference at Step 4 for advanced engineering and physical problems
where the nature of the X-element should be explored analytically rather than
guessed. The method expresses conflicting properties in a length-time (L, T)
basis and seeks solution classes at intersections of trends in Bartini's table.

> This is a specialized exploratory method. Use it for measurable physical
> properties (length, temperature, pressure, velocity, flow rate and so on).
> It is generally unnecessary for organizational or business problems.
> Bartini's dimensional assignments are nonstandard; they do not replace SI,
> conservation laws, constitutive models or experimental evidence.

## Idea

After the first part of ARIZ, we have a technical contradiction involving two
properties and an unknown X-element. The analogy is a search by actions and
then by identifying features: first determine what the tool does to the
product (TC, verbs), then identify the properties of the X-element (PC,
adjectives). The LT basis explores the transition from resources to physical
properties by combining dimensional assignments.

## Bartini's system of kinematic quantities

In this convention, quantities are represented as **LⁿTᵐ**, with length and
time as the chosen bases. The original scheme uses |n+m| ≤ 3 as a suggested
condition for realizability in three-dimensional space; treat this as a
heuristic of the scheme, not an established general physical law. The table
has L on the horizontal axis and T on the vertical axis and may be extended.

| Quantity | LT assignment |
|---|---|
| Length | L¹T⁰ |
| Surface area | L²T⁰ |
| Volume | L³T⁰ |
| Velocity | L¹T⁻¹ |
| Acceleration / gravitational field strength | L¹T⁻² |
| Mass | L³T⁻² |
| Volumetric flow rate | L³T⁻¹ |
| Mass flow rate / current (in this convention) | L³T⁻³ |
| Force | L⁴T⁻⁴ |
| Pressure | L²T⁻⁴ |
| Energy / statistical temperature (dimensionless Boltzmann constant convention) | L⁵T⁻⁴ |
| Specific weight | L¹T⁻⁴ |
| Dynamic viscosity | L²T⁻³ |
| Electric charge | L³T⁻² |
| Electric current | L³T⁻³ |

The scheme absorbs many physical constants into its dimensional convention
and treats most of them as dimensionless, with exceptions such as the speed
of light and gravitational acceleration. This is not the standard SI
treatment. Dimensional analysis can suggest relationships up to dimensionless
functions or factors; it does not uniquely recover a governing equation.

## Three trends in the table

- **Rows:** spatial trends (fixed T exponent, changing L exponent).
- **Columns:** temporal trends (fixed L exponent, changing T exponent).
- **Diagonals:** substance-field-resource (SFR) trends, for which S = n + m
  is constant. A "parent" trend carries the combined diagonal index from the
  conflicting properties.

Seek a candidate X-element at the intersection of the spatial, temporal and
SFR trends. Treat the choice of trends as a modeling assumption.

## AND logic and dimensional balance

Unlike the OR choice of the TC state, here the desired factors must both be
good at once. The original LT heuristic combines their dimensions by
multiplication:

~~~text
L^n T^m = C × dimension(factor 1) × dimension(factor 2)
~~~

C represents the dimensions of omitted factors (initially taken as L⁰T⁰).
Logical conjunction does not in general imply multiplication of physical
quantities; this operation is a proposal rule in the LT heuristic.

## Canonical example: sealing medication ampoules

**UE:** a long flame overheats the medication, while a short flame fails to
seal the capillary adequately. The flame is the tool and the ampoule is the
product.

1. **Space.** The product's capillary length has assignment L¹T⁰. The tool's
   contact surface has one more length exponent, L²T⁰. Extending the
   point → line → surface → volume trend suggests a volume L³T⁰ for the
   X-element rather than a point or line.
2. **Time.** The candidate lies in the temporal column L³Tᵐ.
3. **SFR (AND).** The capillary length (L¹T⁰) and melting temperature
   (L⁵T⁻⁴ in this scheme) must both be suitable. The proposed product is
   C × L⁵T⁻⁴ × L¹T⁰. With dimensionless C this is L⁶T⁻⁴, with diagonal index
   S = +2. Its intersection with L³Tᵐ is L³T⁻¹, the assignment for volumetric
   flow rate.
4. **Solution class:** a replenished or consumable volume. Place the ampoules
   in a cooling medium such as water, remove heat by evaporation or flow, and
   replenish the coolant. Other liquids, gases or ice might also be suitable.
   The heuristic suggests a qualitative class, not a particular material
   or a validated pharmaceutical manufacturing process.

## Quantitative exploration: resource relationships

In a steady process, the governing heat and mass transfer equations may
admit an algebraic reduction. In the original LT example, a speculative
dimensional balance uses volume V, volumetric heat capacity U, dynamic
viscosity W, flame energy E, a contribution coefficient η and the Boltzmann
constant B:

~~~text
R = B × η × E / (V × U × W)
~~~

R denotes a candidate coolant volumetric flow. Within the original scheme this
suggests direct and inverse resource relationships, a link between spatial and
material resources, and a constrained optimization problem when some
parameters are held fixed.

For example, this proposed relation would favor large U × W to minimize R.
That dependence is **not** a validated heat-transfer law. In conventional
engineering, increased viscosity can impair heat transfer or raise pumping
cost; it must not be assumed to reduce required flow. A first-pass steady
sensible-heat balance in SI is instead:

~~~text
Q_dot = rho × c_p × R × delta_T
R = Q_dot / (rho × c_p × delta_T)
~~~

This assumes a known net heat load, negligible other losses and no phase
change; include latent heat, heat-transfer coefficients, geometry, fluid
flow and allowable medication temperature when relevant. Estimate the
parameters independently and validate the result experimentally. Do not use
the LT formula for operating setpoints or safety-critical decisions.

Once a defensible physical objective and constraints are established,
optimization can minimize coolant flow, volume or mass. Lagrange multipliers
apply to suitable equality-constrained problems and Karush–Kuhn–Tucker
conditions to suitable inequality-constrained problems, subject to their
regularity and optimality assumptions.

## X-element contribution (a measure of ideality)

The original method calls the following ratio the X-element's "efficiency":

~~~text
eta_X = D / (Y_K + D)
~~~

- **Y_K:** intensification of the conflict by choosing the tool's extreme
  state (ARIZ step 1.5).
- **D:** the X-element's contribution to eliminating the harm (step 1.6).

Use comparable, nonnegative measures with the same units and a nonzero
denominator. If intensifying the tool alone resolves the problem, D = 0
and eta_X = 0. More additional corrective action raises the ratio and is
less ideal according to this metric. Thus a lower X-element contribution
ratio is preferable, unlike conventional thermodynamic efficiency.

For ampoule sealing, a possible comparison is cooling energy divided by a
defined total energy scale (the original approximation compares cooling and
burner energy); other examples can use comparable volumes or masses. Do not
compare ratios across unrelated problems without a common definition and
normalization.

## Application checklist

1. Express the TC properties in the LT assignments LⁿTᵐ.
2. Propose the spatial trend of the X-element (often one length exponent
   above the tool's geometry in the original heuristic).
3. Identify the temporal column.
4. Combine the properties (AND heuristic) to propose the SFR diagonal S = n+m.
5. Intersect the trends to obtain a candidate dimension and solution class
   (flow, pressure, volume, field and so on).
6. Optionally propose a resource balance, then check it using standard
   dimensions and derive a model from governing laws before optimization.
7. Compare additional X-element contributions and practical ideality.
8. Record the assumptions, measurement requirements, feasible alternatives
   and a test that can reject the proposed mechanism.
