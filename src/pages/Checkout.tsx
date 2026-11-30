import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Header } from '@/components/Header';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { cn } from '@/lib/utils';
import { useCart } from '@/contexts/CartContext';
import { useAuth } from '@/contexts/AuthContext';
import { useCurrency, getPaymentPlan } from '@/contexts/CurrencyContext';
import { useLiveExchangeRates } from '@/hooks/useLiveExchangeRate';
import { createStripeCheckout, redirectToStripeCheckout } from '@/lib/stripe';
import { initializePaystackTransaction } from '@/lib/paystack';
// DHL temporarily disabled at checkout — re-import alongside re-enabling the rate fetch below.
// import { getDHLRates, formatDeliveryEstimate } from '@/lib/dhl';
import { getTopshipRates, getTopshipStates, getTopshipCities, TopshipState } from '@/lib/topship';
import { Loader2, Package, Truck, Tag, Check, ChevronsUpDown } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { supabase } from '@/lib/supabase';
import { getFunctionErrorMessage } from '@/lib/functionError';
import { trackBeginCheckout } from '@/lib/analytics';

// One shipping option in the combined DHL + Topship list shown at checkout.
interface CheckoutShippingRate {
  provider: 'dhl' | 'topship';
  code: string; // DHL product code or Topship pricing tier — unique within a provider
  name: string;
  totalPrice: number; // NGN
  durationLabel: string;
  secondaryLabel: string;
}

interface ShippingAddress {
  email: string;
  fullName: string;
  phone: string;
  address: string; // Combined address line
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

// Expanded country list for global shipping
const COUNTRIES = [
  { code: 'NG', name: 'Nigeria' },
  { code: 'US', name: 'United States' },
  { code: 'GB', name: 'United Kingdom' },
  { code: 'CA', name: 'Canada' },
  { code: 'GH', name: 'Ghana' },
  { code: 'KE', name: 'Kenya' },
  { code: 'ZA', name: 'South Africa' },
  { code: 'AE', name: 'United Arab Emirates' },
  { code: 'AU', name: 'Australia' },
  { code: 'FR', name: 'France' },
  { code: 'DE', name: 'Germany' },
  { code: 'IN', name: 'India' },
  { code: 'IT', name: 'Italy' },
  { code: 'JP', name: 'Japan' },
  { code: 'NL', name: 'Netherlands' },
  { code: 'ES', name: 'Spain' },
  { code: 'CH', name: 'Switzerland' },
];

const Checkout = () => {
  const navigate = useNavigate();
  const { items, getTotalItems } = useCart();
  const { user, isAnonymous, loading: authLoading } = useAuth();
  const { currency, getPrice, formatAsCurrency } = useCurrency();
  const { data: rates, isLoading: ratesLoading } = useLiveExchangeRates();
  const { toast } = useToast();
  // azach.ng → Paystack/NGN, azach.ca → Stripe/USD. Settlement is fixed by domain.
  const payment = getPaymentPlan();
  const [loading, setLoading] = useState(false);
  const [loadingShipping, setLoadingShipping] = useState(false);
  const [shippingRates, setShippingRates] = useState<CheckoutShippingRate[]>([]);
  const [selectedShippingRate, setSelectedShippingRate] = useState<CheckoutShippingRate | null>(null);
  const [billingSameAsShipping, setBillingSameAsShipping] = useState(true);
  const [discountCodeInput, setDiscountCodeInput] = useState('');
  const [appliedDiscount, setAppliedDiscount] = useState<{ code: string; percentOff: number; appliesTo: string } | null>(null);
  const [discountError, setDiscountError] = useState('');
  const [applyingDiscount, setApplyingDiscount] = useState(false);
  // Nigerian state/city lists from Topship — used to lock those fields to values
  // Topship accepts (NG deliveries only). Empty for every other destination.
  const [ngStates, setNgStates] = useState<TopshipState[]>([]);
  const [ngCities, setNgCities] = useState<string[]>([]);
  const [cityPickerOpen, setCityPickerOpen] = useState(false);
  const [shippingAddress, setShippingAddress] = useState<ShippingAddress>({
    email: (!isAnonymous && user?.email) ? user.email : '',
    fullName: '',
    phone: '',
    address: '',
    city: '',
    state: '',
    postalCode: '',
    country: '', // No default - user must select to avoid autofill conflicts
  });

  // Set page title
  useEffect(() => {
    document.title = "Checkout - AZACH";
  }, []);

  // Update email when user changes (but not for anonymous users)
  useEffect(() => {
    if (user?.email && !isAnonymous) {
      setShippingAddress(prev => ({ ...prev, email: user.email || '' }));
    }
  }, [user, isAnonymous]);

  // Clear location fields when country changes to prevent autofill conflicts
  const [previousCountry, setPreviousCountry] = useState<string>('');
  useEffect(() => {
    if (shippingAddress.country && previousCountry && shippingAddress.country !== previousCountry) {
      setShippingAddress(prev => ({
        ...prev,
        city: '',
        state: '',
        postalCode: '',
      }));
    }
    setPreviousCountry(shippingAddress.country);
  }, [shippingAddress.country]);

  // Load Topship's Nigerian state/city lists the first time NG is selected, so the
  // state and city fields become dropdowns locked to values Topship accepts.
  useEffect(() => {
    if (shippingAddress.country !== 'NG' || ngStates.length > 0) return;
    let cancelled = false;
    (async () => {
      try {
        const [states, cities] = await Promise.all([getTopshipStates(), getTopshipCities()]);
        if (!cancelled) {
          setNgStates(states);
          setNgCities(cities);
        }
      } catch (error) {
        console.error('Error loading Topship locations:', error);
      }
    })();
    return () => { cancelled = true; };
  }, [shippingAddress.country, ngStates.length]);

  // Fetch shipping rates when destination changes
  useEffect(() => {
    const fetchShippingRates = async () => {
      // Topship quotes on city + country only — no postal code needed.
      if (!shippingAddress.country || !shippingAddress.city || items.length === 0) return;

      setLoadingShipping(true);
      setShippingRates([]);
      setSelectedShippingRate(null);

      const cartItems = items.map(item => ({
        id: item.id,
        quantity: item.quantity,
      }));

      // NOTE: DHL is temporarily disabled at checkout — only Topship rates are shown for now.
      // The DHL code below is left commented (not deleted) so it can be switched back on:
      // uncomment the getDHLRates call + the DHL result branch, and restore `dhlResult` in the
      // destructuring and the `combined.length === 0` reason check further down.
      const [/* dhlResult, */ topshipResult] = await Promise.allSettled([
        // getDHLRates({
        //   destinationCountry: shippingAddress.country,
        //   destinationPostalCode: shippingAddress.postalCode || undefined,
        //   destinationCity: shippingAddress.city || undefined,
        //   destinationAddressLine1: shippingAddress.address || undefined,
        //   items: cartItems,
        // }),
        getTopshipRates({
          destinationCountry: shippingAddress.country,
          destinationCity: shippingAddress.city,
          items: cartItems,
        }),
      ]);

      const combined: CheckoutShippingRate[] = [];

      // if (dhlResult.status === 'fulfilled') {
      //   for (const rate of dhlResult.value.rates) {
      //     combined.push({
      //       provider: 'dhl',
      //       code: rate.productCode,
      //       name: rate.productName,
      //       totalPrice: rate.totalPrice,
      //       durationLabel: `Estimated: ${formatDeliveryEstimate(rate.estimatedDeliveryDays)}`,
      //       secondaryLabel: `${rate.estimatedDeliveryDays} ${rate.estimatedDeliveryDays === 1 ? 'day' : 'days'}`,
      //     });
      //   }
      // } else {
      //   console.error('Error fetching DHL rates:', dhlResult.reason);
      // }

      if (topshipResult.status === 'fulfilled') {
        for (const rate of topshipResult.value.rates) {
          combined.push({
            provider: 'topship',
            code: rate.pricingTier,
            name: rate.mode,
            totalPrice: rate.totalPrice,
            durationLabel: rate.duration,
            secondaryLabel: rate.pricingTier.replace(/([a-z])([A-Z])/g, '$1 $2'),
          });
        }
      } else {
        console.error('Error fetching Topship rates:', topshipResult.reason);
      }

      combined.sort((a, b) => a.totalPrice - b.totalPrice);
      setShippingRates(combined);

      if (combined.length > 0) {
        setSelectedShippingRate(combined[0]); // cheapest overall
      } else {
        const reason = topshipResult.status === 'rejected' ? topshipResult.reason : null;
        toast({
          title: 'Shipping rates unavailable',
          description: (reason as any)?.message || 'Could not calculate shipping. Please try again.',
          variant: 'destructive',
        });
      }

      setLoadingShipping(false);
    };

    // Debounce shipping rate fetch
    const timeoutId = setTimeout(fetchShippingRates, 800);
    return () => clearTimeout(timeoutId);
  }, [shippingAddress.country, shippingAddress.city, items]);

  const totalItems = getTotalItems();

  // The visitor browses in their local currency (NGN on azach.ng, USD/CAD/… on azach.ca),
  // but the Stripe account can only charge USD — so whatever is on screen is converted to
  // USD at the live rate and that is what we charge.
  const getItemDisplayAmount = (item: (typeof items)[number]): number =>
    currency === 'NGN' ? item.price : (getPrice(item)?.amount ?? item.price);

  // Converts an amount shown in the current display currency into USD. Live rates are
  // quoted as units-per-USD, so every non-USD currency (NGN included) just divides out.
  const convertToUSD = (displayAmount: number): number => {
    if (currency === 'USD' || !rates?.[currency]) return displayAmount;
    return displayAmount / rates[currency];
  };

  // Converts a raw NGN amount (e.g. the DHL shipping quote) into the current display currency.
  const convertFromNGN = (ngnAmount: number): number => {
    if (currency === 'NGN' || !rates?.[currency]) return ngnAmount;
    return (ngnAmount / rates.NGN) * rates[currency];
  };

  // The USD amount actually charged for this item.
  const getItemChargeAmountUSD = (item: (typeof items)[number]): number =>
    convertToUSD(getItemDisplayAmount(item));

  const subtotalDisplay = items.reduce((sum, item) => sum + getItemDisplayAmount(item) * item.quantity, 0);
  const shippingCostNGN = selectedShippingRate?.totalPrice || 0;
  const shippingCostDisplay = convertFromNGN(shippingCostNGN);

  const discountPercent = appliedDiscount?.percentOff ?? 0;
  const appliesTo = appliedDiscount?.appliesTo ?? 'order';
  const discountAmountDisplay = appliesTo === 'shipping'
    ? shippingCostDisplay * (discountPercent / 100)
    : subtotalDisplay * (discountPercent / 100);
  const totalDisplay = subtotalDisplay - (appliesTo === 'order' ? discountAmountDisplay : 0) + shippingCostDisplay - (appliesTo === 'shipping' ? discountAmountDisplay : 0);

  // Charged in USD. Each item's USD price rides on its own Stripe line item; shipping is
  // converted from its NGN quote. The discount is validated and recomputed server-side.
  const shippingChargeUSD = rates?.NGN ? shippingCostNGN / rates.NGN : shippingCostDisplay;

  const handleApplyDiscount = async () => {
    const code = discountCodeInput.trim();
    if (!code) return;

    if (!shippingAddress.email) {
      setDiscountError('Enter your email above first.');
      return;
    }

    setApplyingDiscount(true);
    setDiscountError('');
    try {
      const { data, error } = await supabase.functions.invoke('validate-discount-code', {
        body: { code, email: shippingAddress.email, subtotal: subtotalDisplay },
      });
      if (error) {
        setDiscountError(await getFunctionErrorMessage(error, 'Could not validate that code. Please try again.'));
        setAppliedDiscount(null);
        return;
      }

      if (!data?.valid) {
        setDiscountError(data?.error || 'Invalid discount code');
        setAppliedDiscount(null);
        return;
      }

      setAppliedDiscount({ code: data.code, percentOff: data.percentOff, appliesTo: data.appliesTo || 'order' });
      toast({ title: 'Discount applied', description: `${data.percentOff}% off ${data.appliesTo === 'shipping' ? 'shipping' : 'your order'}.` });
    } catch (error) {
      console.error('Discount validation error:', error);
      setDiscountError('Could not validate that code. Please try again.');
      setAppliedDiscount(null);
    } finally {
      setApplyingDiscount(false);
    }
  };

  const handleRemoveDiscount = () => {
    setAppliedDiscount(null);
    setDiscountCodeInput('');
    setDiscountError('');
  };

  // Only the Stripe path converts to USD, so only it can be blocked on the live rate.
  // Paystack charges NGN base prices directly and never needs an exchange rate.
  const ratePending = payment.provider === 'stripe' && currency !== 'USD' && ratesLoading;

  useEffect(() => {
    // Redirect to cart if empty
    if (items.length === 0) {
      navigate('/cart');
    }
  }, [items, navigate]);

  useEffect(() => {
    if (items.length === 0) return;
    trackBeginCheckout(
      items.map((item) => ({
        item_id: String(item.id),
        item_name: item.name,
        price: getItemDisplayAmount(item),
        quantity: item.quantity,
        item_category: item.category,
      })),
      subtotalDisplay,
      currency
    );
    // Fires once per checkout visit — item identity, not price/qty churn, should trigger this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCheckout = async () => {
    try {
      // Ensure user is loaded
      if (!user?.id) {
        toast({
          title: 'Authentication required',
          description: 'Please wait while we set up your session...',
          variant: 'destructive',
        });
        return;
      }

      // Validate shipping address
      // Postal code is optional — Topship (our only courier) doesn't use it.
      if (!shippingAddress.email || !shippingAddress.fullName || !shippingAddress.phone ||
          !shippingAddress.address || !shippingAddress.city || !shippingAddress.state ||
          !shippingAddress.country) {
        toast({
          title: 'Missing information',
          description: 'Please fill in all required shipping address fields.',
          variant: 'destructive',
        });
        return;
      }

      // A shipping method must be selected — if a destination returns no rates
      // (some locations have none), the customer cannot proceed to payment.
      if (!selectedShippingRate) {
        toast({
          title: 'No shipping method available',
          description: 'We couldn’t find a delivery option for this address. Please check your city/address or try a different one.',
          variant: 'destructive',
        });
        return;
      }

      setLoading(true);

      if (payment.provider === 'paystack') {
        // azach.ng: charge NGN directly off the base prices via Paystack. No FX — the
        // display currency a shopper may have toggled to doesn't affect settlement.
        const cartItems = items.map(item => ({
          id: item.id,
          name: item.name,
          price: item.price, // NGN base price
          quantity: item.quantity,
          image: item.image,
          size: item.size,
        }));

        const checkout = await initializePaystackTransaction(
          cartItems,
          user.id, // anonymous or authenticated
          shippingAddress.email,
          'NGN',
          shippingAddress,
          shippingCostNGN,
          appliedDiscount?.code,
          selectedShippingRate?.provider,
          selectedShippingRate?.code
        );

        window.location.href = checkout.authorization_url;
        return;
      }

      // azach.ca: cart items priced in USD for the actual Stripe charge — converted from
      // whatever currency the order was shown in at the live rate.
      const cartItems = items.map(item => ({
        id: item.id,
        name: item.name,
        price: getItemChargeAmountUSD(item),
        quantity: item.quantity,
        image: item.image,
        size: item.size,
      }));

      // Create the Stripe Checkout Session and hand off to its hosted payment page.
      const checkout = await createStripeCheckout(
        cartItems,
        user.id, // anonymous or authenticated
        shippingAddress.email,
        shippingAddress,
        shippingChargeUSD,
        appliedDiscount?.code,
        selectedShippingRate?.provider,
        selectedShippingRate?.code
      );

      redirectToStripeCheckout(checkout);
    } catch (error: any) {
      console.error('Checkout error:', error);

      // Show the actual error message from the API
      const errorMessage = error.response?.data?.message || error.message || 'Something went wrong. Please try again.';

      toast({
        title: 'Checkout failed',
        description: errorMessage,
        variant: 'destructive',
      });
      setLoading(false);
    }
  };

  if (items.length === 0) {
    return null;
  }

  return (
    <div className="min-h-screen">
      <Header />
      <div className="container mx-auto px-4 py-12">
        <div className="max-w-4xl mx-auto">
          <h1 className="text-4xl font-semibold mb-8">Checkout</h1>

          <div className="grid md:grid-cols-2 gap-8">
            {/* Shipping Address Form */}
            <div>
              <h2 className="text-2xl font-semibold mb-6">Shipping Address</h2>
              <div className="space-y-4">
                <div>
                  <Label htmlFor="email">Email *</Label>
                  <Input
                    id="email"
                    type="email"
                    value={shippingAddress.email}
                    onChange={(e) => {
                      setShippingAddress({ ...shippingAddress, email: e.target.value });
                      if (appliedDiscount) handleRemoveDiscount();
                    }}
                    placeholder="your.email@example.com"
                    required
                    disabled={!!user && !isAnonymous}
                  />
                </div>
                <div>
                  <Label htmlFor="fullName">Full Name *</Label>
                  <Input
                    id="fullName"
                    value={shippingAddress.fullName}
                    onChange={(e) => setShippingAddress({ ...shippingAddress, fullName: e.target.value })}
                    placeholder="John Doe"
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="phone">Phone Number *</Label>
                  <Input
                    id="phone"
                    type="tel"
                    value={shippingAddress.phone}
                    onChange={(e) => setShippingAddress({ ...shippingAddress, phone: e.target.value })}
                    placeholder="+1 234 567 8900"
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="country">Country *</Label>
                  <Select
                    value={shippingAddress.country}
                    onValueChange={(value) => setShippingAddress({ ...shippingAddress, country: value })}
                  >
                    <SelectTrigger id="country">
                      <SelectValue placeholder="Select country" />
                    </SelectTrigger>
                    <SelectContent>
                      {COUNTRIES.map((country) => (
                        <SelectItem key={country.code} value={country.code}>
                          {country.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label htmlFor="address">Address *</Label>
                  <Input
                    id="address"
                    value={shippingAddress.address}
                    onChange={(e) => setShippingAddress({ ...shippingAddress, address: e.target.value })}
                    placeholder="123 Main St, Apt 4B"
                    required
                  />
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <Label htmlFor="state">State/Province *</Label>
                    {shippingAddress.country === 'NG' ? (
                      // Nigeria: a native <select> locked to Topship's state list — the OS
                      // picker is far easier on mobile than Radix's scroll-arrow dropdown.
                      <select
                        id="state"
                        value={shippingAddress.state}
                        onChange={(e) => setShippingAddress({ ...shippingAddress, state: e.target.value })}
                        disabled={ngStates.length === 0}
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-base ring-offset-background focus-visible:outline-none focus-visible:ring-0 focus-visible:border-foreground disabled:cursor-not-allowed disabled:opacity-50 md:text-sm"
                      >
                        <option value="" disabled>
                          {ngStates.length === 0 ? 'Loading states…' : 'Select state'}
                        </option>
                        {ngStates.map((s) => (
                          <option key={s.code} value={s.name}>{s.name}</option>
                        ))}
                      </select>
                    ) : (
                      <Input
                        id="state"
                        value={shippingAddress.state}
                        onChange={(e) => setShippingAddress({ ...shippingAddress, state: e.target.value })}
                        placeholder="Lagos"
                        required
                      />
                    )}
                  </div>
                  <div>
                    <Label htmlFor="city">City *</Label>
                    {shippingAddress.country === 'NG' ? (
                      // Nigeria: lock to Topship's city list (searchable) so we send an exact match.
                      <Popover open={cityPickerOpen} onOpenChange={setCityPickerOpen}>
                        <PopoverTrigger asChild>
                          <Button
                            type="button"
                            variant="outline"
                            role="combobox"
                            aria-expanded={cityPickerOpen}
                            className="w-full justify-between font-normal"
                            disabled={ngCities.length === 0}
                          >
                            <span className={cn('truncate', !shippingAddress.city && 'text-muted-foreground')}>
                              {shippingAddress.city || (ngCities.length === 0 ? 'Loading cities…' : 'Select city')}
                            </span>
                            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
                          <Command>
                            <CommandInput placeholder="Search city…" />
                            <CommandList>
                              <CommandEmpty>No matching city.</CommandEmpty>
                              <CommandGroup>
                                {ngCities.map((city) => (
                                  <CommandItem
                                    key={city}
                                    value={city}
                                    onSelect={() => {
                                      // Use the closure value — cmdk lowercases the onSelect arg,
                                      // but Topship needs the exact (uppercase) cityName.
                                      setShippingAddress({ ...shippingAddress, city });
                                      setCityPickerOpen(false);
                                    }}
                                  >
                                    <Check
                                      className={cn(
                                        'mr-2 h-4 w-4',
                                        shippingAddress.city === city ? 'opacity-100' : 'opacity-0'
                                      )}
                                    />
                                    {city}
                                  </CommandItem>
                                ))}
                              </CommandGroup>
                            </CommandList>
                          </Command>
                        </PopoverContent>
                      </Popover>
                    ) : (
                      <Input
                        id="city"
                        value={shippingAddress.city}
                        onChange={(e) => setShippingAddress({ ...shippingAddress, city: e.target.value })}
                        placeholder="Lagos"
                        required
                      />
                    )}
                  </div>
                </div>
                <div>
                  <Label htmlFor="postalCode">Postal Code (optional)</Label>
                  <Input
                    id="postalCode"
                    value={shippingAddress.postalCode}
                    onChange={(e) => setShippingAddress({ ...shippingAddress, postalCode: e.target.value })}
                    placeholder="100001"
                  />
                </div>
              </div>

              {/* Shipping Options */}
              {shippingAddress.country && (
                <div className="mt-6">
                  <h3 className="text-lg font-semibold mb-3 flex items-center gap-2">
                    <Truck className="w-5 h-5" />
                    Shipping Method
                  </h3>
                  {loadingShipping ? (
                    <div className="flex items-center justify-center p-6 bg-muted rounded-lg">
                      <Loader2 className="w-6 h-6 animate-spin mr-2" />
                      <span>Calculating shipping rates...</span>
                    </div>
                  ) : shippingRates.length > 0 ? (
                    <div className="space-y-2">
                      {shippingRates.map((rate) => (
                        <div
                          key={`${rate.provider}-${rate.code}`}
                          className={`p-4 border rounded-lg cursor-pointer transition-colors ${
                            selectedShippingRate?.provider === rate.provider && selectedShippingRate?.code === rate.code
                              ? 'border-primary bg-primary/5'
                              : 'border-muted hover:border-primary/50'
                          }`}
                          onClick={() => setSelectedShippingRate(rate)}
                        >
                          <div className="flex justify-between items-center">
                            <div>
                              <div className="flex items-center gap-2">
                                <p className="font-medium">{rate.name}</p>
                                <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                                  {rate.provider === 'dhl' ? 'DHL' : 'Topship'}
                                </span>
                              </div>
                              <p className="text-sm text-muted-foreground">{rate.durationLabel}</p>
                            </div>
                            <div className="text-right">
                              <p className="font-semibold">
                                {formatAsCurrency(convertFromNGN(rate.totalPrice), currency)}
                              </p>
                              <p className="text-xs text-muted-foreground">{rate.secondaryLabel}</p>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : shippingAddress.city ? (
                    // A destination was entered but Topship returned no rates for it.
                    <div className="p-6 bg-destructive/10 border border-destructive/30 rounded-lg text-center text-destructive">
                      <Package className="w-8 h-8 mx-auto mb-2 opacity-70" />
                      <p className="font-medium">No delivery options for this location</p>
                      <p className="text-sm mt-1">We can’t ship to this address yet. Please try a different city or address.</p>
                    </div>
                  ) : (
                    <div className="p-6 bg-muted rounded-lg text-center text-muted-foreground">
                      <Package className="w-8 h-8 mx-auto mb-2 opacity-50" />
                      <p>Enter your delivery address to see shipping options</p>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Order Summary */}
            <div>
              <div className="bg-muted rounded-lg p-6 mb-6 sticky top-24">
                <h2 className="text-xl font-semibold mb-4">Order Summary</h2>
                <div className="space-y-4 mb-4 max-h-64 overflow-y-auto">
                  {items.map((item) => (
                    <div key={`${item.id}-${item.size || ''}`} className="flex justify-between items-center">
                      <div className="flex items-center gap-4">
                        <img
                          src={item.image}
                          alt={item.name}
                          className="w-16 h-20 object-cover rounded"
                        />
                        <div>
                          <p className="font-medium">{item.name}</p>
                          <p className="text-sm text-muted-foreground">
                            {item.size ? `Size: ${item.size} · ` : ''}Qty: {item.quantity}
                          </p>
                        </div>
                      </div>
                      <p className="font-semibold">
                        {formatAsCurrency(getItemDisplayAmount(item) * item.quantity, currency)}
                      </p>
                    </div>
                  ))}
                </div>

                <div className="border-t pt-4 pb-2">
                  {appliedDiscount ? (
                    <div className="flex items-center justify-between p-3 bg-primary/5 border border-primary/20 rounded-lg text-sm">
                      <div className="flex items-center gap-2">
                        <Tag className="w-4 h-4 text-primary" />
                        <span>
                          Code <span className="font-semibold">{appliedDiscount.code}</span> applied — {appliedDiscount.percentOff}% off {appliedDiscount.appliesTo === 'shipping' ? 'shipping' : 'order'}

                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={handleRemoveDiscount}
                        className="text-muted-foreground hover:text-foreground underline text-xs"
                      >
                        Remove
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <div className="flex gap-2">
                        <Input
                          value={discountCodeInput}
                          onChange={(e) => setDiscountCodeInput(e.target.value)}
                          placeholder="Discount code"
                          className="flex-1"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          onClick={handleApplyDiscount}
                          disabled={applyingDiscount || !discountCodeInput.trim()}
                        >
                          {applyingDiscount ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Apply'}
                        </Button>
                      </div>
                      {discountError && <p className="text-xs text-destructive">{discountError}</p>}
                    </div>
                  )}
                </div>

                <div className="border-t pt-4 space-y-2">
                  <div className="flex justify-between text-sm">
                    <span>Subtotal ({totalItems} {totalItems === 1 ? 'item' : 'items'})</span>
                    <span>{formatAsCurrency(subtotalDisplay, currency)}</span>
                  </div>
                  {appliedDiscount && (
                    <div className="flex justify-between text-sm text-primary">
                      <span>Discount ({appliedDiscount.percentOff}% {appliedDiscount.appliesTo === 'shipping' ? 'shipping' : ''})</span>
                      <span>-{formatAsCurrency(discountAmountDisplay, currency)}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-sm">
                    <span>Shipping</span>
                    {loadingShipping || ratePending ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : selectedShippingRate ? (
                      <span>{formatAsCurrency(shippingCostDisplay, currency)}</span>
                    ) : (
                      <span className="text-muted-foreground">Calculate</span>
                    )}
                  </div>
                  {selectedShippingRate && (
                    <p className="text-xs text-muted-foreground flex items-center gap-1">
                      <Truck className="w-3 h-3" />
                      via {selectedShippingRate.productName}
                    </p>
                  )}
                  <div className="flex justify-between text-lg font-semibold pt-2 border-t">
                    <span>Total</span>
                    <span>{formatAsCurrency(totalDisplay, currency)}</span>
                  </div>
                  {currency !== payment.chargeCurrency && (
                    <p className="text-xs text-muted-foreground text-center pt-1">
                      Charged to your card in {payment.chargeCurrency === 'NGN' ? 'Naira' : 'US Dollars'} at the current exchange rate.
                    </p>
                  )}
                </div>

                {/* Checkout Button */}
                <Button
                  size="lg"
                  className="w-full mt-6"
                  onClick={handleCheckout}
                  disabled={loading || loadingShipping || authLoading || ratePending || !user?.id || !selectedShippingRate}
                >
                  {loading ? (
                    <>
                      <Loader2 className="mr-2 h-5 w-5 animate-spin" />
                      Processing...
                    </>
                  ) : authLoading ? (
                    <>
                      <Loader2 className="mr-2 h-5 w-5 animate-spin" />
                      Loading...
                    </>
                  ) : (
                    'Proceed to Payment'
                  )}
                </Button>

                <p className="text-center text-xs text-muted-foreground mt-4">
                  Secure payment powered by {payment.provider === 'paystack' ? 'Paystack' : 'Stripe'}. Your payment information is encrypted and secure.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Checkout;
